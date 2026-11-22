/**
 * File credential store (SPEC §4.2 `credentialStore: file`, and the `auto` fallback):
 * `<configDir>/credentials.json`, `{ "version": 1, "entries": { "<account>": "<value>" } }`.
 *
 * - POSIX: the directory is created 0700 and the file 0600; a file readable by group or others
 *   is refused (like ssh with a private key) instead of being used.
 * - Windows: the file lives in the per-user profile and is not encrypted (doctor warns, M22).
 * - Writes are atomic (temp file in the same directory, then rename) and serialised within the
 *   process; each write re-reads the file first, so entries written by another process survive
 *   unless both write at the same instant (last writer wins).
 */
import { randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { assertAccount } from './accounts.js';
import type { CredentialStore } from './credential-store.js';

export interface FileStoreOptions {
  readonly platform?: NodeJS.Platform;
}

const MAX_FILE_BYTES = 1024 * 1024;

export class FileCredentialStore implements CredentialStore {
  readonly kind = 'file' as const;
  readonly #file: string;
  readonly #posix: boolean;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(filePath: string, options: FileStoreOptions = {}) {
    if (!path.isAbsolute(filePath)) throw new Error('credentials file path must be absolute');
    this.#file = filePath;
    this.#posix = (options.platform ?? process.platform) !== 'win32';
  }

  async get(account: string): Promise<string | null> {
    assertAccount(account);
    const entries = await this.#read();
    return entries.get(account) ?? null;
  }

  async set(account: string, value: string): Promise<void> {
    assertAccount(account);
    if (value === '') throw new Error('refusing to store an empty credential');
    return this.#serial(async () => {
      const entries = await this.#read();
      entries.set(account, value);
      await this.#write(entries);
    });
  }

  async delete(account: string): Promise<boolean> {
    assertAccount(account);
    return this.#serial(async () => {
      const entries = await this.#read();
      if (!entries.delete(account)) return false;
      await this.#write(entries);
      return true;
    });
  }

  #serial<T>(task: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(task, task);
    this.#queue = run.catch(() => undefined);
    return run;
  }

  async #read(): Promise<Map<string, string>> {
    let text: string;
    try {
      const info = await stat(this.#file);
      if (!info.isFile()) throw new Error('credentials path is not a regular file');
      if (this.#posix && (info.mode & 0o077) !== 0) {
        throw new Error(
          'credentials file is readable by other users; run chmod 600 on it (or delete it)',
        );
      }
      if (info.size > MAX_FILE_BYTES) throw new Error('credentials file is too large');
      text = await readFile(this.#file, 'utf8');
    } catch (err) {
      if ((err as { code?: unknown }).code === 'ENOENT') return new Map();
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      // Never echo the parser message: it can quote the file content.
      throw new Error('credentials file is not valid JSON');
    }
    const entries = (parsed as { version?: unknown; entries?: unknown } | null)?.entries;
    if (
      (parsed as { version?: unknown } | null)?.version !== 1 ||
      typeof entries !== 'object' ||
      entries === null ||
      Array.isArray(entries)
    ) {
      throw new Error('credentials file has an unexpected format');
    }
    const out = new Map<string, string>();
    for (const [k, v] of Object.entries(entries)) {
      if (typeof v === 'string' && v !== '') out.set(k, v);
    }
    return out;
  }

  async #write(entries: Map<string, string>): Promise<void> {
    const dir = path.dirname(this.#file);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const sorted = [...entries.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    // Object.fromEntries and JSON.parse both create own properties, so even an account named
    // "__proto__" round-trips as data; entries are held in a Map in memory.
    const body = `${JSON.stringify({ version: 1, entries: Object.fromEntries(sorted) }, null, 2)}\n`;
    const tmp = path.join(dir, `.credentials.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await writeFile(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
      if (this.#posix) await chmod(tmp, 0o600); // explicit, whatever the umask
      await rename(tmp, this.#file);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
  }
}
