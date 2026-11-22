import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import {
  createWriteEnv,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';

const ID = '1'.repeat(32);
const ATT = '3'.repeat(32);

let env: WriteEnv | undefined;
let allowed: string;
let outside: string;

beforeAll(async () => {
  allowed = await mkdtemp(path.join(tmpdir(), 'sb-up-'));
  outside = await mkdtemp(path.join(tmpdir(), 'sb-out-'));
  await writeFile(path.join(allowed, 'notes.txt'), 'synthetic file body');
  await writeFile(path.join(outside, 'secret.txt'), 'not uploaded');
});

afterAll(async () => {
  await rm(allowed, { recursive: true, force: true });
  await rm(outside, { recursive: true, force: true });
});

afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  env = await createWriteEnv(options);
  return env;
}

/** The target record exists, and uploads are answered with metadata built from the query. */
function serveUploads(e: WriteEnv, table = 'incident'): void {
  e.on(({ method, url }) =>
    method === 'GET' && url.pathname === `/api/now/table/${table}/${ID}`
      ? reply({ result: { sys_id: ID, number: 'INC0000001' } })
      : undefined,
  );
  e.on(({ method, url, body, headers }) => {
    if (method !== 'POST' || url.pathname !== '/api/now/attachment/file') return undefined;
    return reply(
      {
        result: {
          sys_id: ATT,
          file_name: url.searchParams.get('file_name'),
          content_type: headers['content-type'],
          size_bytes: String(body.length),
          table_name: url.searchParams.get('table_name'),
          table_sys_id: url.searchParams.get('table_sys_id'),
          sys_created_on: '2026-01-01 00:00:00',
          sys_created_by: 'synthetic',
        },
      },
      201,
    );
  });
}

const BASE = { table: 'incident', sysId: ID, fileName: 'notes.txt', contentType: 'text/plain' };

describe('attachment_upload', () => {
  it('uploads text to the record and returns the attachment metadata', async () => {
    const e = await start();
    serveUploads(e);
    const r = await e.call('attachment_upload', { ...BASE, text: 'héllo' });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      tier: 'write',
      attachment: {
        sysId: ATT,
        fileName: 'notes.txt',
        contentType: 'text/plain',
        sizeBytes: 6,
        table: 'incident',
        tableSysId: ID,
      },
    });
    const [post] = e.writes();
    expect(post?.url.pathname).toBe('/api/now/attachment/file');
    expect(Object.fromEntries(post?.url.searchParams ?? [])).toEqual({
      table_name: 'incident',
      table_sys_id: ID,
      file_name: 'notes.txt',
    });
    expect(post?.headers['content-type']).toBe('text/plain');
    expect(post?.body.toString('utf8')).toBe('héllo');
  });

  it('decodes base64 content', async () => {
    const e = await start();
    serveUploads(e);
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const r = await e.call('attachment_upload', {
      ...BASE,
      fileName: 'blob.bin',
      contentType: 'application/octet-stream',
      base64: bytes.toString('base64'),
    });
    expect(r.isError).toBe(false);
    expect(e.writes()[0]?.body.equals(bytes)).toBe(true);
  });

  it('reads a file inside uploads.allowedDirs', async () => {
    const e = await start({ allowedDirs: [allowed] });
    serveUploads(e);
    const r = await e.call('attachment_upload', { ...BASE, path: path.join(allowed, 'notes.txt') });
    expect(r.isError).toBe(false);
    expect(e.writes()[0]?.body.toString('utf8')).toBe('synthetic file body');
  });

  it('refuses paths when no upload directory is configured', async () => {
    const e = await start();
    serveUploads(e);
    const err = await e.error('attachment_upload', {
      ...BASE,
      path: path.join(allowed, 'notes.txt'),
    });
    expect(err['code']).toBe('PATH_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it.each([
    ['outside', () => path.join(outside, 'secret.txt')],
    ['relative', () => 'notes.txt'],
    ['missing', () => path.join(allowed, 'nope.txt')],
    ['traversal', () => path.join(allowed, '..', path.basename(outside), 'secret.txt')],
  ])('refuses a %s path with PATH_FORBIDDEN', async (_label, p) => {
    const e = await start({ allowedDirs: [allowed] });
    serveUploads(e);
    const err = await e.error('attachment_upload', { ...BASE, path: p() });
    expect(err['code']).toBe('PATH_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it.skipIf(process.platform === 'win32')('refuses a symlink that escapes', async () => {
    const link = path.join(allowed, 'escape.txt');
    await symlink(path.join(outside, 'secret.txt'), link);
    const e = await start({ allowedDirs: [allowed] });
    serveUploads(e);
    const err = await e.error('attachment_upload', { ...BASE, path: link });
    expect(err['code']).toBe('PATH_FORBIDDEN');
    await rm(link);
  });

  it.each([
    [{}, 'text'],
    [{ text: 'a', base64: 'YQ==' }, 'base64'],
    [{ text: 'a', path: '/x' }, 'path'],
  ])('needs exactly one content source (%o)', async (source, argument) => {
    const e = await start();
    const err = await e.error('attachment_upload', { ...BASE, ...source });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(err['message']).toContain(argument);
    expect(e.requests).toHaveLength(0);
  });

  it.each([
    [{ base64: 'not base64!' }, 'base64'],
    [{ base64: 'YQ=' }, 'base64'],
    [{ fileName: '../evil.txt', text: 'a' }, 'fileName'],
    [{ fileName: 'a\\b.txt', text: 'a' }, 'fileName'],
    [{ fileName: 'tab\there.txt', text: 'a' }, 'fileName'],
    [{ fileName: '..', text: 'a' }, 'fileName'],
    [{ fileName: '   ', text: 'a' }, 'fileName'],
    [{ text: 'é'.repeat(5 * 1024 * 1024 + 1) }, 'text'],
    [{ contentType: 'text/plain; charset=utf-8', text: 'a' }, 'contentType'],
    [{ contentType: 'nonsense', text: 'a' }, 'contentType'],
  ])('rejects %o', async (args, argument) => {
    const e = await start();
    serveUploads(e);
    const err = await e.error('attachment_upload', { ...BASE, ...args });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(err['message']).toContain(argument);
    expect(e.writes()).toHaveLength(0);
  });

  it('reports NOT_FOUND when the record does not exist, without uploading', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/incident/${ID}`
        ? reply({ error: { message: 'No Record found' } }, 404)
        : undefined,
    );
    const err = await e.error('attachment_upload', { ...BASE, text: 'a' });
    expect(err['code']).toBe('NOT_FOUND');
    expect(e.writes()).toHaveLength(0);
  });

  it('takes the tier of the table', async () => {
    const writeOnly = await start({ tiers: ['write'] });
    const cmdb = await writeOnly.error('attachment_upload', {
      ...BASE,
      table: 'cmdb_ci_server',
      text: 'a',
    });
    expect(cmdb['code']).toBe('TIER_DISABLED');
    expect(cmdb['message']).toContain('cmdb_write');
    const denied = await writeOnly.error('attachment_upload', {
      ...BASE,
      table: 'sys_certificate',
      text: 'a',
    });
    expect(denied['code']).toBe('TIER_DISABLED');
    expect(writeOnly.writes()).toHaveLength(0);
    await writeOnly.close();

    const e = await start({ tiers: ['cmdb_write'] });
    serveUploads(e, 'cmdb_ci_server');
    const ok = await e.call('attachment_upload', { ...BASE, table: 'cmdb_ci_server', text: 'a' });
    expect(ok.data['tier']).toBe('cmdb_write');
  });

  it('asks for confirmation on production', async () => {
    const e = await start({
      environment: 'production',
      tiers: ['write'],
      productionAllowTiers: ['write'],
    });
    serveUploads(e);
    const first = await e.call('attachment_upload', { ...BASE, text: 'abc' });
    expect(first.data['status']).toBe('confirmation_required');
    expect(String(first.data['summary'])).toContain('Attach notes.txt (text/plain, 3 bytes)');
    expect(String(first.data['summary'])).toContain('INC0000001');
    expect(e.writes()).toHaveLength(0);
    const second = await e.call('attachment_upload', {
      ...BASE,
      text: 'abc',
      confirmToken: first.data['confirmToken'],
    });
    expect(second.isError).toBe(false);
    expect(e.writes()).toHaveLength(1);
  });
});

function serveAttachment(e: WriteEnv, tableName: string): void {
  e.on(({ method, url }) => {
    if (url.pathname !== `/api/now/attachment/${ATT}`) return undefined;
    if (method === 'GET') {
      return reply({
        result: {
          sys_id: ATT,
          file_name: 'notes.txt',
          content_type: 'text/plain',
          size_bytes: '42',
          table_name: tableName,
          table_sys_id: ID,
        },
      });
    }
    return method === 'DELETE' ? { status: 204 } : undefined;
  });
}

describe('unexpected responses', () => {
  it('reports SN_UNAVAILABLE when an upload or a metadata read has no record', async () => {
    const e = await start();
    serveUploads(e);
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/now/attachment/file' ? reply({}, 201) : undefined,
    );
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/attachment/${ATT}`
        ? reply({ result: [] })
        : undefined,
    );
    expect((await e.error('attachment_upload', { ...BASE, text: 'a' }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
    expect((await e.error('attachment_delete', { attachmentId: ATT }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
  });
});

describe('attachment_delete', () => {
  it('asks first, then deletes by the table of the owning record', async () => {
    const e = await start();
    serveAttachment(e, 'incident');
    const first = await e.call('attachment_delete', { attachmentId: ATT });
    expect(first.data['status']).toBe('confirmation_required');
    const summary = String(first.data['summary']);
    expect(summary).toContain('Delete attachment notes.txt (42 bytes)');
    expect(summary).toContain(`incident ${ID}`);
    expect(e.writes()).toHaveLength(0);

    const done = await e.call('attachment_delete', {
      attachmentId: ATT,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data).toMatchObject({
      attachmentId: ATT,
      deleted: true,
      fileName: 'notes.txt',
      table: 'incident',
      tier: 'write',
    });
    expect(e.writes().map((w) => `${w.method} ${w.url.pathname}`)).toEqual([
      `DELETE /api/now/attachment/${ATT}`,
    ]);
  });

  it('classifies image-field attachments (ZZ_YY<table>) by their table', async () => {
    const e = await start({ tiers: ['write'] });
    serveAttachment(e, 'ZZ_YYsys_user');
    const r = await e.call('attachment_delete', { attachmentId: ATT });
    expect(r.data['status']).toBe('confirmation_required');
  });

  it.each([
    ['cmdb_ci_server', 'cmdb_write'],
    ['', 'elevated'],
    ['Odd.Table', 'elevated'],
  ])('needs the tier of %o (%s)', async (tableName, tier) => {
    const e = await start({ tiers: ['write'] });
    serveAttachment(e, tableName);
    const err = await e.error('attachment_delete', { attachmentId: ATT });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(err['message']).toContain(tier);
    expect(e.writes()).toHaveLength(0);
  });

  it('deletes an unclassifiable attachment with elevated on', async () => {
    const e = await start({ tiers: ['elevated'] });
    serveAttachment(e, '');
    const first = await e.call('attachment_delete', { attachmentId: ATT });
    expect(String(first.data['summary'])).toContain('(no table)');
    const done = await e.call('attachment_delete', {
      attachmentId: ATT,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data['tier']).toBe('elevated');
  });

  it('never deletes attachments of denylisted tables', async () => {
    const e = await start({ tiers: ['write', 'elevated'] });
    serveAttachment(e, 'sys_certificate');
    const err = await e.error('attachment_delete', { attachmentId: ATT });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it('reports NOT_FOUND for an unknown attachment', async () => {
    const e = await start();
    e.on(({ url }) =>
      url.pathname === `/api/now/attachment/${ATT}` ? reply({ error: {} }, 404) : undefined,
    );
    const err = await e.error('attachment_delete', { attachmentId: ATT });
    expect(err['code']).toBe('NOT_FOUND');
  });

  it('returns a declined result when the user declines the elicitation', async () => {
    const e = await start({ elicit: () => Promise.resolve({ action: 'cancel' }) });
    serveAttachment(e, 'incident');
    const r = await e.call('attachment_delete', { attachmentId: ATT });
    expect(r.data['status']).toBe('declined');
    expect(e.writes()).toHaveLength(0);
  });
});
