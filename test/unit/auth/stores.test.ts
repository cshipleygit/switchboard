import { mkdtemp, readFile, rm, stat, writeFile, chmod, mkdir, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { assertAccount, refreshAccount } from '../../../src/auth/accounts.js';
import { KEYCHAIN_SERVICE, openCredentialStore } from '../../../src/auth/credential-store.js';
import { FileCredentialStore } from '../../../src/auth/file-store.js';
import {
  KeychainCredentialStore,
  loadKeyring,
  type KeyringEntry,
  type KeyringModule,
} from '../../../src/auth/keychain.js';
import { ConfigError } from '../../../src/config/errors.js';

const POSIX = process.platform !== 'win32';

/** A fake `@napi-rs/keyring` backed by a Map. */
function fakeKeyring(options: { broken?: boolean } = {}) {
  const data = new Map<string, string>();
  const seen: Array<[string, string]> = [];
  class AsyncEntry implements KeyringEntry {
    readonly #key: string;
    constructor(service: string, account: string) {
      seen.push([service, account]);
      this.#key = `${service}/${account}`;
    }
    getPassword() {
      if (options.broken === true) return Promise.reject(new Error('no secret service'));
      return Promise.resolve(data.get(this.#key) ?? null);
    }
    setPassword(password: string) {
      data.set(this.#key, password);
      return Promise.resolve();
    }
    deletePassword() {
      return Promise.resolve(data.delete(this.#key));
    }
  }
  const mod: KeyringModule = { AsyncEntry };
  return { mod, data, seen };
}

describe('accounts', () => {
  it('builds the refresh account and validates names', () => {
    expect(refreshAccount('pdi')).toBe('pdi:refresh');
    expect(() => assertAccount('pdi:refresh')).not.toThrow();
    for (const bad of ['', 'a b', 'a/b', 'x'.repeat(129), 'a\nb']) {
      expect(() => assertAccount(bad)).toThrow(/invalid credential account/);
    }
  });
});

describe('KeychainCredentialStore', () => {
  it('stores under service switchboard and treats empty values as absent', async () => {
    const k = fakeKeyring();
    const store = new KeychainCredentialStore(k.mod, KEYCHAIN_SERVICE);
    expect(store.kind).toBe('keychain');
    expect(await store.get('dev:refresh')).toBeNull();
    await store.set('dev:refresh', 'synthetic-value');
    expect(await store.get('dev:refresh')).toBe('synthetic-value');
    expect(k.seen[0]).toEqual(['switchboard', 'dev:refresh']);
    k.data.set('switchboard/empty', '');
    expect(await store.get('empty')).toBeNull();
    expect(await store.delete('dev:refresh')).toBe(true);
    expect(await store.delete('dev:refresh')).toBe(false);
    await expect(store.set('dev:refresh', '')).rejects.toThrow(/empty/);
    await expect(store.get('bad account')).rejects.toThrow(/invalid credential account/);
  });
});

describe('loadKeyring', () => {
  it('returns the module (named or default export), or null', async () => {
    const { mod } = fakeKeyring();
    expect(await loadKeyring(() => Promise.resolve(mod))).toBe(mod);
    expect(await loadKeyring(() => Promise.resolve({ default: mod }))).toBe(mod);
    expect(await loadKeyring(() => Promise.resolve({ something: 1 }))).toBeNull();
    expect(await loadKeyring(() => Promise.resolve(null))).toBeNull();
    expect(await loadKeyring(() => Promise.reject(new Error('not installed')))).toBeNull();
  });

  it('loads the real optional package when it is installed', async () => {
    // Loading only; nothing is read from or written to the OS keychain here.
    const mod = await loadKeyring();
    if (mod !== null) expect(typeof mod.AsyncEntry).toBe('function');
  });
});

describe('FileCredentialStore', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'switchboard-store-'));
    file = path.join(dir, 'nested', 'credentials.json');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('round-trips entries and creates the file atomically', async () => {
    const store = new FileCredentialStore(file);
    expect(store.kind).toBe('file');
    expect(await store.get('dev:refresh')).toBeNull();
    await store.set('dev:refresh', 'synthetic-1');
    await store.set('b:refresh', 'synthetic-2');
    expect(await store.get('dev:refresh')).toBe('synthetic-1');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      version: 1,
      entries: { 'b:refresh': 'synthetic-2', 'dev:refresh': 'synthetic-1' },
    });
    expect(await store.delete('dev:refresh')).toBe(true);
    expect(await store.delete('dev:refresh')).toBe(false);
    expect(await store.get('dev:refresh')).toBeNull();
    // No temp files left behind.
    expect(await readdir(path.dirname(file))).toEqual(['credentials.json']);
  });

  it('serialises concurrent writes without losing entries', async () => {
    const store = new FileCredentialStore(file);
    await Promise.all(
      Array.from({ length: 10 }, (_, i) => store.set(`a${i}:refresh`, `synthetic-${i}`)),
    );
    for (let i = 0; i < 10; i++) expect(await store.get(`a${i}:refresh`)).toBe(`synthetic-${i}`);
  });

  it('keeps entries written by another process (re-reads before writing)', async () => {
    const a = new FileCredentialStore(file);
    const b = new FileCredentialStore(file);
    await a.set('one', 'synthetic-1');
    await b.set('two', 'synthetic-2');
    expect(await a.get('one')).toBe('synthetic-1');
    expect(await a.get('two')).toBe('synthetic-2');
  });

  it('keeps going after a failed write', async () => {
    const store = new FileCredentialStore(file);
    await expect(store.set('dev', '')).rejects.toThrow(/empty/);
    await expect(store.set('bad account', 'x')).rejects.toThrow(/invalid credential account/);
    await store.set('dev', 'synthetic-ok');
    expect(await store.get('dev')).toBe('synthetic-ok');
  });

  it('round-trips an account named __proto__ as data', async () => {
    const store = new FileCredentialStore(file);
    await store.set('__proto__', 'synthetic-proto');
    expect(await store.get('__proto__')).toBe('synthetic-proto');
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
  });

  it.each([
    ['invalid JSON', '{nope', /not valid JSON/],
    ['the wrong version', '{"version":2,"entries":{}}', /unexpected format/],
    ['an array of entries', '{"version":1,"entries":[]}', /unexpected format/],
    ['null', 'null', /unexpected format/],
  ])('refuses a file with %s, without quoting it', async (_n, content, message) => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, content, { mode: 0o600 });
    const err = await new FileCredentialStore(file).get('x').catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(message);
    expect((err as Error).message).not.toContain('nope');
  });

  it('ignores non-string and empty values', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"version":1,"entries":{"a":1,"b":"","c":"synthetic"}}', {
      mode: 0o600,
    });
    const store = new FileCredentialStore(file);
    expect(await store.get('a')).toBeNull();
    expect(await store.get('b')).toBeNull();
    expect(await store.get('c')).toBe('synthetic');
  });

  it('refuses a directory, an oversize file and a relative path', async () => {
    await mkdir(file, { recursive: true });
    await expect(new FileCredentialStore(file).get('x')).rejects.toThrow(/not a regular file/);
    await rm(file, { recursive: true });
    await writeFile(file, 'x'.repeat(1024 * 1024 + 1), { mode: 0o600 });
    await expect(new FileCredentialStore(file).get('x')).rejects.toThrow(/too large/);
    expect(() => new FileCredentialStore('credentials.json')).toThrow(/absolute/);
  });

  it('leaves no temp file behind when a write fails', async () => {
    // A directory where the file should be: the write fails (at the read-before-write).
    await mkdir(file, { recursive: true });
    const store = new FileCredentialStore(file, { platform: 'win32' });
    await expect(store.set('x', 'synthetic')).rejects.toThrow();
    const leftovers = (await readdir(path.dirname(file))).filter((f) => f.endsWith('.tmp'));
    expect(leftovers).toEqual([]);
  });

  it.runIf(POSIX)('creates 0700 directories and 0600 files on POSIX', async () => {
    const store = new FileCredentialStore(file);
    await store.set('dev', 'synthetic');
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect((await stat(path.dirname(file))).mode & 0o777).toBe(0o700);
  });

  it.runIf(POSIX)('refuses a file readable by group or others on POSIX', async () => {
    const store = new FileCredentialStore(file);
    await store.set('dev', 'synthetic');
    await chmod(file, 0o644);
    await expect(store.get('dev')).rejects.toThrow(/readable by other users/);
  });

  it('does not check permission bits on Windows', async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"version":1,"entries":{"dev":"synthetic"}}', { mode: 0o644 });
    expect(await new FileCredentialStore(file, { platform: 'win32' }).get('dev')).toBe('synthetic');
  });
});

describe('openCredentialStore', () => {
  const filePath = path.join(tmpdir(), 'switchboard-never-written', 'credentials.json');

  it('file: always the file store, without loading the keyring', async () => {
    let loaded = false;
    const opened = await openCredentialStore('file', {
      filePath,
      loadKeyring: () => {
        loaded = true;
        return Promise.resolve(null);
      },
    });
    expect(opened.store.kind).toBe('file');
    expect(loaded).toBe(false);
  });

  it('auto: the keychain when it works', async () => {
    const k = fakeKeyring();
    const opened = await openCredentialStore('auto', {
      filePath,
      loadKeyring: () => Promise.resolve(k.mod),
    });
    expect(opened.store.kind).toBe('keychain');
    expect(opened.fallbackReason).toBeUndefined();
    // The probe only reads.
    expect(k.data.size).toBe(0);
  });

  it.each([
    ['not installed', () => Promise.resolve(null), /not installed/],
    ['broken', () => Promise.resolve(fakeKeyring({ broken: true }).mod), /not usable/],
  ])('auto: falls back to the file store when the keyring is %s', async (_n, load, reason) => {
    const opened = await openCredentialStore('auto', {
      filePath,
      platform: 'win32',
      loadKeyring: load,
    });
    expect(opened.store.kind).toBe('file');
    expect(opened.fallbackReason).toMatch(reason);
  });

  it('keychain: fails clearly when unavailable', async () => {
    const err = await openCredentialStore('keychain', {
      filePath,
      loadKeyring: () => Promise.resolve(fakeKeyring({ broken: true }).mod),
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as ConfigError).code).toBe('CONFIG_INVALID');
    expect((err as ConfigError).message).toMatch(/credentialStore is "keychain"/);
  });

  it('keychain: the keychain store when available', async () => {
    const opened = await openCredentialStore('keychain', {
      filePath,
      loadKeyring: () => Promise.resolve(fakeKeyring().mod),
    });
    expect(opened.store.kind).toBe('keychain');
  });
});
