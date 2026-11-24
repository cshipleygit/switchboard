import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ValidationError } from '../../../src/validation/errors.js';
import {
  isInside,
  noFollowFlag,
  readContainedFile,
  resolveUploadPath,
} from '../../../src/validation/paths.js';

let root: string;
let allowed: string;
let outside: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), 'switchboard-paths-')));
  allowed = path.join(root, 'up');
  outside = path.join(root, 'outside');
  await mkdir(path.join(allowed, 'sub'), { recursive: true });
  await mkdir(outside, { recursive: true });
  await mkdir(path.join(root, 'up-evil'), { recursive: true });
  await writeFile(path.join(allowed, 'a.txt'), 'synthetic upload');
  await writeFile(path.join(allowed, 'sub', 'b.txt'), 'nested');
  await writeFile(path.join(outside, 'secret.txt'), 'outside');
  await writeFile(path.join(root, 'up-evil', 'c.txt'), 'sibling');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function rejection(p: Promise<unknown>, pattern: RegExp): Promise<void> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ValidationError);
    expect((err as ValidationError).code).toBe('VALIDATION_ERROR');
    expect((err as Error).message).toMatch(pattern);
    return;
  }
  throw new Error('expected a rejection');
}

/** Creates a symlink, or returns false where the OS doesn't allow it (Windows without privilege). */
async function trySymlink(
  target: string,
  link: string,
  type: 'file' | 'junction',
): Promise<boolean> {
  try {
    await symlink(target, link, type);
    return true;
  } catch {
    return false;
  }
}

describe('isInside', () => {
  it('handles POSIX paths', () => {
    const p = path.posix;
    expect(isInside('/a/b', '/a/b/c', p)).toBe(true);
    expect(isInside('/a/b', '/a/b/..c', p)).toBe(true);
    expect(isInside('/a/b', '/a/b', p)).toBe(false);
    expect(isInside('/a/b', '/a/bc', p)).toBe(false);
    expect(isInside('/a/b', '/a', p)).toBe(false);
    expect(isInside('/a/b', '/a/b/../c', p)).toBe(false);
  });

  it('handles Windows paths, including case and drive differences', () => {
    const w = path.win32;
    expect(isInside('C:\\Up', 'c:\\up\\file.txt', w)).toBe(true);
    expect(isInside('C:\\Up', 'D:\\Up\\file.txt', w)).toBe(false);
    expect(isInside('C:\\Up', 'C:\\Up-evil\\file.txt', w)).toBe(false);
  });
});

describe('resolveUploadPath', () => {
  it('resolves a file inside an allowed directory', async () => {
    const file = path.join(allowed, 'a.txt');
    await expect(resolveUploadPath(file, [allowed])).resolves.toEqual({ realPath: file, size: 16 });
    await expect(
      resolveUploadPath(path.join(allowed, 'sub', 'b.txt'), [outside, allowed]),
    ).resolves.toMatchObject({ size: 6 });
  });

  it('refuses when uploads are disabled', async () => {
    await rejection(resolveUploadPath(path.join(allowed, 'a.txt'), []), /disabled/);
  });

  it.each([
    ['a non-string', 5, /must be a file path/],
    ['an empty string', '', /must be a file path/],
    ['a relative path', 'up/a.txt', /absolute/],
  ])('rejects %s', async (_n, input, pattern) => {
    await rejection(resolveUploadPath(input, [allowed]), pattern);
  });

  it('rejects NUL characters', async () => {
    await rejection(
      resolveUploadPath(`${allowed}${path.sep}a.txt${String.fromCharCode(0)}.png`, [allowed]),
      /NUL/,
    );
  });

  it('rejects missing files', async () => {
    await rejection(resolveUploadPath(path.join(allowed, 'none.txt'), [allowed]), /not found/);
  });

  it.each([
    ['a file outside', () => path.join(outside, 'secret.txt')],
    ['a .. traversal', () => path.join(allowed, '..', 'outside', 'secret.txt')],
    ['a sibling with the same prefix', () => path.join(root, 'up-evil', 'c.txt')],
    ['the allowed directory itself', () => allowed],
  ])('rejects %s', async (_n, input) => {
    await rejection(resolveUploadPath(input(), [allowed]), /outside the allowed/);
  });

  it('says "outside", not "not found", for a missing file outside (no existence oracle)', async () => {
    await rejection(
      resolveUploadPath(path.join(outside, 'no-such-file.txt'), [allowed]),
      /outside the allowed/,
    );
  });

  it.runIf(process.platform === 'win32')(
    'refuses a UNC path before any filesystem call',
    async () => {
      // `.invalid` never resolves; the lexical check refuses it before realpath runs.
      await rejection(
        resolveUploadPath('\\\\switchboard.invalid\\share\\a.txt', [allowed]),
        /outside the allowed/,
      );
    },
  );

  it('ignores allowed directories that do not exist', async () => {
    await rejection(
      resolveUploadPath(path.join(allowed, 'a.txt'), [path.join(root, 'missing')]),
      /outside the allowed/,
    );
  });

  it('rejects a directory inside the allowed directory', async () => {
    await rejection(resolveUploadPath(path.join(allowed, 'sub'), [allowed]), /regular file/);
  });

  it('enforces the size limit', async () => {
    await rejection(
      resolveUploadPath(path.join(allowed, 'a.txt'), [allowed], 'path', 4),
      /at most 4 bytes/,
    );
  });

  it('rejects a directory link that escapes', async () => {
    const link = path.join(allowed, 'escape');
    expect(await trySymlink(outside, link, 'junction')).toBe(true);
    await rejection(
      resolveUploadPath(path.join(link, 'secret.txt'), [allowed]),
      /outside the allowed/,
    );
  });

  it('follows a directory link that stays inside', async () => {
    const link = path.join(allowed, 'alias');
    expect(await trySymlink(path.join(allowed, 'sub'), link, 'junction')).toBe(true);
    await expect(resolveUploadPath(path.join(link, 'b.txt'), [allowed])).resolves.toMatchObject({
      realPath: path.join(allowed, 'sub', 'b.txt'),
    });
  });

  it('rejects a file symlink that escapes (where the OS allows creating one)', async () => {
    const link = path.join(allowed, 'link.txt');
    if (!(await trySymlink(path.join(outside, 'secret.txt'), link, 'file'))) return;
    await rejection(resolveUploadPath(link, [allowed]), /outside the allowed/);
  });

  it('accepts an allowed directory given through a link', async () => {
    const linkedAllowed = path.join(root, 'linked-up');
    expect(await trySymlink(allowed, linkedAllowed, 'junction')).toBe(true);
    await expect(
      resolveUploadPath(path.join(allowed, 'a.txt'), [linkedAllowed]),
    ).resolves.toBeDefined();
  });
});

describe('noFollowFlag', () => {
  it('uses O_NOFOLLOW where the platform has it, else 0', () => {
    expect(noFollowFlag({ O_NOFOLLOW: 0x20000 })).toBe(0x20000);
    expect(noFollowFlag({})).toBe(0);
  });
});

describe('readContainedFile', () => {
  it('returns the file content', async () => {
    const buf = await readContainedFile(path.join(allowed, 'a.txt'), [allowed]);
    expect(buf.toString('utf8')).toBe('synthetic upload');
  });

  it('reads an empty file', async () => {
    await writeFile(path.join(allowed, 'empty.txt'), '');
    expect(await readContainedFile(path.join(allowed, 'empty.txt'), [allowed])).toHaveLength(0);
  });

  it('applies the same checks as resolveUploadPath', async () => {
    await rejection(
      readContainedFile(path.join(outside, 'secret.txt'), [allowed]),
      /outside the allowed/,
    );
    await rejection(
      readContainedFile(path.join(allowed, 'a.txt'), [allowed], 'path', 3),
      /at most 3 bytes/,
    );
  });
});
