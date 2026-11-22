/**
 * The open-time re-checks in readContainedFile, driven by a wrapped file handle that
 * reports a different identity or size than the vetted file (simulating a swap or growth).
 */
import type { BigIntStats } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ValidationError } from '../../../src/validation/errors.js';
import { readContainedFile } from '../../../src/validation/paths.js';

vi.mock('node:fs/promises', async (importOriginal) => {
  const orig = await importOriginal<typeof import('node:fs/promises')>();
  return { ...orig, open: vi.fn(orig.open), realpath: vi.fn(orig.realpath) };
});

type Handle = Awaited<ReturnType<typeof fsp.open>>;
const realOpen = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'))
  .open;

let root: string;
let allowed: string;
let file: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'switchboard-race-')));
  allowed = path.join(root, 'up');
  await mkdir(allowed, { recursive: true });
  file = path.join(allowed, 'a.txt');
  await writeFile(file, 'synthetic upload');
});

afterEach(async () => {
  vi.mocked(fsp.open).mockReset();
  vi.mocked(fsp.open).mockImplementation(realOpen);
  await rm(root, { recursive: true, force: true });
});

/** Opens the real file but lets the test alter what `stat` and `read` report. */
function wrapOpen(alter: { stat?: (s: BigIntStats) => BigIntStats; extraBytes?: number }): void {
  vi.mocked(fsp.open).mockImplementationOnce(async (...args: Parameters<typeof fsp.open>) => {
    const handle = await realOpen(...args);
    let extra = alter.extraBytes ?? 0;
    const wrapped = Object.create(handle) as Handle;
    Object.assign(wrapped, {
      stat: async () => {
        const s = await handle.stat({ bigint: true });
        return alter.stat === undefined ? s : alter.stat(s);
      },
      read: async (buffer: Buffer, offset: number, length: number, position: null) => {
        const r = await handle.read(buffer, offset, length, position);
        if (r.bytesRead === 0 && extra > 0) {
          const n = Math.min(extra, length);
          buffer.fill(120, offset, offset + n);
          extra -= n;
          return { bytesRead: n, buffer };
        }
        return r;
      },
      close: () => handle.close(),
    });
    return wrapped;
  });
}

async function expectChanged(pattern: RegExp): Promise<void> {
  try {
    await readContainedFile(file, [allowed], 'path', 32);
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as Error).message).toMatch(pattern);
    return;
  }
  throw new Error('expected a rejection');
}

describe('readContainedFile race checks', () => {
  it('rejects when the opened file has a different inode', async () => {
    wrapOpen({ stat: (s) => Object.assign(Object.create(s) as BigIntStats, { ino: s.ino + 1n }) });
    await expectChanged(/changed while it was being checked/);
  });

  it('rejects when the opened file is on a different device', async () => {
    wrapOpen({ stat: (s) => Object.assign(Object.create(s) as BigIntStats, { dev: s.dev + 1n }) });
    await expectChanged(/changed while it was being checked/);
  });

  it('rejects when the opened handle is not a regular file', async () => {
    wrapOpen({
      stat: (s) => Object.assign(Object.create(s) as BigIntStats, { isFile: () => false }),
    });
    await expectChanged(/changed while it was being checked/);
  });

  it('rejects when the path resolves elsewhere after opening', async () => {
    wrapOpen({});
    const orig = (await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises'))
      .realpath;
    let calls = 0;
    vi.mocked(fsp.realpath).mockImplementation(async (p, o) => {
      calls++;
      // 1: input path, 2: allowed dir (vetting), 3: post-open re-resolve → pretend it moved.
      if (calls === 3) return path.join(root, 'elsewhere.txt');
      return orig(p, o);
    });
    try {
      await expectChanged(/changed while it was being checked/);
    } finally {
      vi.mocked(fsp.realpath).mockImplementation(orig);
    }
  });

  it('rejects when the opened file is larger than the limit', async () => {
    wrapOpen({ stat: (s) => Object.assign(Object.create(s) as BigIntStats, { size: 1000n }) });
    await expectChanged(/at most 32 bytes/);
  });

  it('rejects when the file grows while it is read', async () => {
    wrapOpen({ extraBytes: 100 });
    await expectChanged(/at most 32 bytes/);
  });
});
