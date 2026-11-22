/**
 * Edits a config file in place (SPEC §12.3): read the raw JSON, apply a change, validate the
 * result with the same schema `loadConfig` uses, then write it atomically (temp file in the same
 * directory, then rename). POSIX mode 0644: the config never holds secrets.
 *
 * The file is rewritten as 2-space JSON, so custom formatting is not kept.
 */
import { randomBytes } from 'node:crypto';
import { chmod, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ConfigError } from './errors.js';
import { parseJson, validateConfig } from './load.js';

export type JsonObject = Record<string, unknown>;

export async function updateConfigFile(
  filePath: string,
  change: (raw: JsonObject) => JsonObject,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch {
    throw new ConfigError('CONFIG_NOT_FOUND', `Cannot read config file ${filePath}`);
  }
  const raw = parseJson(text, filePath);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('CONFIG_INVALID', `${filePath}: the top level must be an object`);
  }
  const next = change(raw as JsonObject);
  validateConfig(next, 'file');

  const body = `${JSON.stringify(next, null, 2)}\n`;
  const tmp = path.join(path.dirname(filePath), `.config.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, body, { encoding: 'utf8', mode: 0o644, flag: 'wx' });
    if (platform !== 'win32') await chmod(tmp, 0o644);
    await rename(tmp, filePath);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}
