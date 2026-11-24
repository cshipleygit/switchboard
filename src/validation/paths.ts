/**
 * Upload path containment (SPEC §12.3).
 *
 * A path is accepted only if, as written (resolved lexically, before any filesystem call), it
 * lies inside one of `uploads.allowedDirs` (as configured or realpath-resolved), and, after
 * `realpath`, inside one of the realpath-resolved `uploads.allowedDirs`. `readContainedFile` then opens the file
 * without following a final symlink and checks that the opened file is the one that was
 * vetted, which closes the swap-a-symlink-after-the-check race.
 */
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import path from 'node:path';
import { ValidationError } from './errors.js';

export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/** True when `child` is strictly inside `parent` (both already resolved). */
export function isInside(
  parent: string,
  child: string,
  pathApi: path.PlatformPath = path,
): boolean {
  const rel = pathApi.relative(parent, child);
  return (
    rel !== '' && rel !== '..' && !rel.startsWith(`..${pathApi.sep}`) && !pathApi.isAbsolute(rel)
  );
}

async function resolveAllowedDirs(allowedDirs: readonly string[]): Promise<string[]> {
  const out: string[] = [];
  for (const dir of allowedDirs) {
    try {
      out.push(await realpath(dir));
    } catch {
      // A configured directory that doesn't exist allows nothing.
    }
  }
  return out;
}

export interface ContainedFile {
  /** The fully resolved path. */
  readonly realPath: string;
  readonly size: number;
}

/**
 * Resolves `inputPath` and checks containment, type and size. Throws `VALIDATION_ERROR`.
 */
export async function resolveUploadPath(
  inputPath: unknown,
  allowedDirs: readonly string[],
  argument = 'path',
  maxBytes = MAX_UPLOAD_BYTES,
): Promise<ContainedFile> {
  if (allowedDirs.length === 0) {
    throw new ValidationError(
      argument,
      'path uploads are disabled (set uploads.allowedDirs in the config)',
    );
  }
  if (typeof inputPath !== 'string' || inputPath === '')
    throw new ValidationError(argument, 'must be a file path');
  if (inputPath.includes('\0'))
    throw new ValidationError(argument, 'must not contain NUL characters');
  if (!path.isAbsolute(inputPath)) throw new ValidationError(argument, 'must be an absolute path');

  // Check the path as written before touching the filesystem. Otherwise `realpath` on an
  // outside path would tell the caller whether it exists, and on Windows a UNC path
  // (\\host\share\...) would open an SMB connection that can send the user's NTLM hash.
  const dirs = await resolveAllowedDirs(allowedDirs);
  const lexical = path.resolve(inputPath);
  const asConfigured = allowedDirs.map((dir) => path.resolve(dir));
  if (![...asConfigured, ...dirs].some((dir) => isInside(dir, lexical))) {
    throw new ValidationError(argument, 'is outside the allowed upload directories');
  }

  let real: string;
  try {
    real = await realpath(inputPath);
  } catch {
    throw new ValidationError(argument, 'file not found');
  }
  if (!dirs.some((dir) => isInside(dir, real))) {
    throw new ValidationError(argument, 'is outside the allowed upload directories');
  }
  const info = await lstat(real);
  if (!info.isFile()) throw new ValidationError(argument, 'must be a regular file');
  if (info.size > maxBytes)
    throw new ValidationError(argument, `must be at most ${maxBytes} bytes`);
  return { realPath: real, size: info.size };
}

/**
 * The `O_NOFOLLOW` open flag where the platform has one (POSIX), else 0 (Windows, where
 * `readContainedFile`'s identity check after opening still applies).
 */
export function noFollowFlag(flags: { readonly O_NOFOLLOW?: number }): number {
  return flags.O_NOFOLLOW ?? 0;
}

/**
 * Validates `inputPath` as above, then reads it, re-checking after opening that the open
 * file is the vetted one and is still inside an allowed directory.
 */
export async function readContainedFile(
  inputPath: unknown,
  allowedDirs: readonly string[],
  argument = 'path',
  maxBytes = MAX_UPLOAD_BYTES,
): Promise<Buffer> {
  const vetted = await resolveUploadPath(inputPath, allowedDirs, argument, maxBytes);
  const before = await lstat(vetted.realPath, { bigint: true });
  const handle = await open(vetted.realPath, constants.O_RDONLY | noFollowFlag(constants));
  try {
    const opened = await handle.stat({ bigint: true });
    const again = await realpath(vetted.realPath);
    const dirs = await resolveAllowedDirs(allowedDirs);
    if (
      opened.dev !== before.dev ||
      opened.ino !== before.ino ||
      !opened.isFile() ||
      again !== vetted.realPath ||
      !dirs.some((dir) => isInside(dir, again))
    ) {
      throw new ValidationError(argument, 'the file changed while it was being checked');
    }
    if (opened.size > BigInt(maxBytes))
      throw new ValidationError(argument, `must be at most ${maxBytes} bytes`);
    // Read at most maxBytes + 1 so a file that grows after fstat is still caught.
    const buf = Buffer.alloc(maxBytes + 1);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, total, buf.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes)
        throw new ValidationError(argument, `must be at most ${maxBytes} bytes`);
    }
    return buf.subarray(0, total);
  } finally {
    await handle.close();
  }
}
