/**
 * Merges one server entry into an MCP client's JSON config (SPEC §13.1 step 4): read the
 * existing file, set `<key>.<name>`, keep everything else, back the original up to
 * `<file>.bak-<timestamp>`, and write atomically (temp file in the same folder, then rename).
 * Nothing here handles secrets; the entry the wizard passes holds only a config path.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from '../../config/errors.js';
import { parseJson } from '../../config/load.js';

type Json = Record<string, unknown>;

export interface MergePlan {
  readonly filePath: string;
  readonly key: string;
  readonly name: string;
  readonly entry: Readonly<Record<string, unknown>>;
  /** The file exists already. */
  readonly fileExists: boolean;
  /** An entry with this name is already there and will be replaced. */
  readonly replaces: boolean;
  /** The full new file text. */
  readonly nextText: string;
  /** What the wizard shows: just the part being merged. */
  readonly snippet: string;
}

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

export async function planMerge(
  filePath: string,
  key: string,
  name: string,
  entry: Readonly<Record<string, unknown>>,
): Promise<MergePlan> {
  let text: string | undefined;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code !== 'ENOENT') {
      throw new ConfigError('CONFIG_NOT_FOUND', `Cannot read ${filePath}`);
    }
  }
  let root: Json = {};
  if (text !== undefined && text.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = parseJson(text, filePath);
    } catch {
      throw new ConfigError(
        'CONFIG_PARSE_ERROR',
        `${filePath} is not plain JSON (comments or trailing commas?). Nothing was changed; add the entry by hand.`,
      );
    }
    if (!isObject(parsed)) {
      throw new ConfigError('CONFIG_INVALID', `${filePath}: the top level must be an object`);
    }
    root = parsed;
  }
  const existingServers = root[key];
  if (existingServers !== undefined && !isObject(existingServers)) {
    throw new ConfigError('CONFIG_INVALID', `${filePath}: "${key}" must be an object`);
  }
  const servers: Json = existingServers ?? {};
  const replaces = Object.hasOwn(servers, name);
  const next: Json = { ...root, [key]: { ...servers, [name]: entry } };
  return {
    filePath,
    key,
    name,
    entry,
    fileExists: text !== undefined,
    replaces,
    nextText: `${JSON.stringify(next, null, 2)}\n`,
    snippet: JSON.stringify({ [key]: { [name]: entry } }, null, 2),
  };
}

export interface MergeResult {
  /** Where the original went, when there was one. */
  readonly backupPath?: string;
}

/** `20261122T091500Z`: sorts, and has no characters Windows forbids in file names. */
export function stamp(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
}

export async function applyMerge(
  plan: MergePlan,
  now: Date = new Date(),
  platform: NodeJS.Platform = process.platform,
): Promise<MergeResult> {
  const dir = path.dirname(plan.filePath);
  await mkdir(dir, { recursive: true });
  let mode = 0o644;
  let backupPath: string | undefined;
  if (plan.fileExists) {
    mode = (await stat(plan.filePath)).mode & 0o777;
    backupPath = `${plan.filePath}.bak-${stamp(now)}`;
    await copyFile(plan.filePath, backupPath);
  }
  const tmp = path.join(dir, `.switchboard.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, plan.nextText, {
      encoding: 'utf8',
      flag: 'wx',
      ...(platform === 'win32' ? {} : { mode }),
    });
    await rename(tmp, plan.filePath);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return backupPath === undefined ? {} : { backupPath };
}
