import { mkdtemp, readFile, rm, stat, writeFile, chmod } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger, type AuditEntry, type LogSink } from '../../../src/logging/logger.js';
import { REDACTED, clearKnownSecrets, registerSecret } from '../../../src/logging/redact.js';

// Synthetic values only.
const SECRET = 'synthetic-secret-Hy27c';
const FIXED = new Date('2026-11-21T10:00:00.000Z');

class MemorySink implements LogSink {
  readonly chunks: string[] = [];
  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }
  get text(): string {
    return this.chunks.join('');
  }
  lines(): Record<string, unknown>[] {
    return this.text
      .split('\n')
      .filter((l) => l !== '')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

let sink: MemorySink;
let dir: string;

beforeEach(async () => {
  sink = new MemorySink();
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-log-'));
});

afterEach(async () => {
  clearKnownSecrets();
  vi.restoreAllMocks();
  await rm(dir, { recursive: true, force: true });
});

describe('createLogger', () => {
  it('writes one JSON object per line with ts, level and msg', () => {
    const log = createLogger({ stream: sink, now: () => FIXED });
    log.info('started', { version: '0.0.0' });
    expect(sink.chunks).toHaveLength(1);
    expect(sink.chunks[0]?.endsWith('\n')).toBe(true);
    expect(sink.lines()).toEqual([
      { ts: FIXED.toISOString(), level: 'info', msg: 'started', version: '0.0.0' },
    ]);
  });

  it('filters by level (default info)', () => {
    const log = createLogger({ stream: sink });
    expect(log.level).toBe('info');
    log.debug('hidden');
    log.info('i');
    log.warn('w');
    log.error('e');
    expect(sink.lines().map((l) => l['level'])).toEqual(['info', 'warn', 'error']);

    const quiet = createLogger({ level: 'error', stream: sink });
    expect(quiet.isEnabled('warn')).toBe(false);
    expect(quiet.isEnabled('error')).toBe(true);

    const verbose = createLogger({ level: 'debug', stream: sink });
    verbose.debug('shown');
    expect(sink.lines().at(-1)?.['msg']).toBe('shown');
  });

  it('keeps newlines in messages inside a single line', () => {
    const log = createLogger({ stream: sink });
    log.info('a\nb');
    expect(sink.text.split('\n').filter((l) => l !== '')).toHaveLength(1);
  });

  it('prefixes caller fields that collide with reserved keys', () => {
    const log = createLogger({ stream: sink, now: () => FIXED });
    log.info('m', { ts: 'x', level: 'y', msg: 'z' });
    expect(sink.lines()[0]).toMatchObject({
      ts: FIXED.toISOString(),
      level: 'info',
      msg: 'm',
      'field.ts': 'x',
      'field.level': 'y',
      'field.msg': 'z',
    });
  });

  it('child loggers add bound fields and share the sink', () => {
    const log = createLogger({ stream: sink }).child({ instance: 'dev' }).child({ tool: 't' });
    log.warn('w', { extra: 1 });
    expect(sink.lines()[0]).toMatchObject({ instance: 'dev', tool: 't', extra: 1 });
  });

  it('writes to process.stderr by default and never to stdout', () => {
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const out = vi.spyOn(process.stdout, 'write');
    const log = createLogger();
    log.error('to stderr');
    expect(err).toHaveBeenCalledTimes(1);
    expect(out).not.toHaveBeenCalled();
  });
});

describe('audit lines', () => {
  it('contain only the audit fields', () => {
    const log = createLogger({ stream: sink, now: () => FIXED });
    const entry = {
      tool: 'table_get',
      instance: 'dev',
      environment: 'development',
      tier: 'read',
      table: 'incident',
      sysId: '0123456789abcdef0123456789abcdef',
      outcome: 'ok',
      durationMs: 12,
      // Not part of AuditEntry: must be dropped even if a caller sneaks it in.
      fields: { short_description: 'should not be logged' },
      query: 'active=true',
    } as AuditEntry;
    log.audit(entry);
    expect(sink.lines()).toEqual([
      {
        ts: FIXED.toISOString(),
        level: 'info',
        msg: 'tool call',
        audit: true,
        tool: 'table_get',
        instance: 'dev',
        environment: 'development',
        tier: 'read',
        table: 'incident',
        sysId: '0123456789abcdef0123456789abcdef',
        outcome: 'ok',
        durationMs: 12,
      },
    ]);
  });

  it('omits optional fields that are absent', () => {
    const log = createLogger({ stream: sink });
    log.audit({
      tool: 'instance_list',
      instance: 'dev',
      environment: 'test',
      tier: 'read',
      outcome: 'ok',
      durationMs: 1,
    });
    const line = sink.lines()[0];
    expect(line).not.toHaveProperty('table');
    expect(line).not.toHaveProperty('sysId');
  });

  it('are suppressed below info level', () => {
    const log = createLogger({ level: 'warn', stream: sink });
    log.audit({
      tool: 't',
      instance: 'i',
      environment: 'e',
      tier: 'read',
      outcome: 'ok',
      durationMs: 0,
    });
    expect(sink.chunks).toHaveLength(0);
  });
});

describe('a known secret never appears in log output', () => {
  it('is scrubbed from messages, fields, errors, bound fields and audit lines, on every level and sink', async () => {
    registerSecret(SECRET);
    const file = path.join(dir, 'sb.log');
    const log = createLogger({ level: 'debug', stream: sink, file });
    const child = log.child({ note: `bound ${SECRET}` });

    child.debug(`debug ${SECRET}`, {
      url: `https://example1.service-now.com/x?password=${SECRET}`,
    });
    child.info(SECRET, { value: SECRET, list: [SECRET, { deep: SECRET }] });
    child.warn('warn', { err: new Error(`failed with ${SECRET}`, { cause: new Error(SECRET) }) });
    child.error('error', { headers: new Headers({ authorization: `Basic ${SECRET}` }) });
    child.audit({
      tool: SECRET,
      instance: SECRET,
      environment: 'test',
      tier: 'read',
      outcome: SECRET,
      durationMs: 1,
    });
    log.close();

    const fileText = await readFile(file, 'utf8');
    for (const text of [sink.text, fileText]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain(encodeURIComponent(SECRET));
      expect(text).toContain(REDACTED);
    }
    expect(fileText).toBe(sink.text);
  });
});

describe('log file', () => {
  it('appends to the file', async () => {
    const file = path.join(dir, 'sb.log');
    await writeFile(file, 'previous\n');
    const log = createLogger({ stream: sink, file });
    log.info('next');
    log.close();
    log.close(); // idempotent
    const text = await readFile(file, 'utf8');
    expect(text.startsWith('previous\n')).toBe(true);
    expect(text).toContain('"msg":"next"');
  });

  it.skipIf(process.platform === 'win32')(
    'creates the file with mode 0600 and tightens an existing file',
    async () => {
      const created = path.join(dir, 'new.log');
      createLogger({ stream: sink, file: created }).close();
      expect((await stat(created)).mode & 0o777).toBe(0o600);

      const existing = path.join(dir, 'old.log');
      await writeFile(existing, '');
      await chmod(existing, 0o644);
      createLogger({ stream: sink, file: existing }).close();
      expect((await stat(existing)).mode & 0o777).toBe(0o600);
    },
  );

  it('falls back to stderr only when the file cannot be opened', () => {
    const log = createLogger({ stream: sink, file: path.join(dir, 'missing-dir', 'sb.log') });
    log.info('still logged');
    const lines = sink.lines();
    expect(lines[0]).toMatchObject({
      level: 'error',
      msg: 'cannot open log file; logging to stderr only',
      code: 'ENOENT',
    });
    expect(lines[1]).toMatchObject({ msg: 'still logged' });
  });

  it('treats file: null as no file', () => {
    const log = createLogger({ stream: sink, file: null });
    log.info('x');
    log.close();
    expect(sink.lines()).toHaveLength(1);
  });
});
