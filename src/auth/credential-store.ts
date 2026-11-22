/**
 * Where refresh tokens and `keychain:` secrets live (SPEC §4.2), chosen by `credentialStore`:
 *
 * - `auto` (default): the OS keychain if `@napi-rs/keyring` loads and works, else the file store.
 * - `keychain`: keychain only; fails with a clear error if it is unavailable.
 * - `file`: `<configDir>/credentials.json` only.
 *
 * A store also serves as the `KeychainReader` for `keychain:` references in the config.
 */
import { ConfigError } from '../config/errors.js';
import type { KeychainReader } from '../config/secrets.js';
import { FileCredentialStore } from './file-store.js';
import { KeychainCredentialStore, loadKeyring, type KeyringModule } from './keychain.js';

/** Service name used for every keychain entry. */
export const KEYCHAIN_SERVICE = 'switchboard';

export interface CredentialStore extends KeychainReader {
  readonly kind: 'keychain' | 'file';
  get(account: string): Promise<string | null>;
  set(account: string, value: string): Promise<void>;
  /** Returns whether an entry existed. */
  delete(account: string): Promise<boolean>;
}

export type CredentialStoreMode = 'auto' | 'keychain' | 'file';

export interface OpenStoreOptions {
  /** Path of `credentials.json` (normally `config/paths.ts` `credentialsPath()`). */
  readonly filePath: string;
  /** Loads the keyring module; tests inject a fake. Defaults to importing `@napi-rs/keyring`. */
  readonly loadKeyring?: () => Promise<KeyringModule | null>;
  readonly platform?: NodeJS.Platform;
}

export interface OpenedStore {
  readonly store: CredentialStore;
  /** Why `auto` fell back to the file store; never contains a secret. */
  readonly fallbackReason?: string;
}

/** Account read by the availability probe. It is never written. */
const PROBE_ACCOUNT = 'switchboard-probe';

async function tryKeychain(
  load: () => Promise<KeyringModule | null>,
): Promise<{ store: KeychainCredentialStore } | { reason: string }> {
  const mod = await load();
  if (mod === null) return { reason: '@napi-rs/keyring is not installed or failed to load' };
  const store = new KeychainCredentialStore(mod, KEYCHAIN_SERVICE);
  try {
    // A read of a missing entry succeeds (null) when the OS store works; it throws when the
    // store is missing or locked (e.g. Linux without a Secret Service).
    await store.get(PROBE_ACCOUNT);
  } catch {
    return { reason: 'the OS keychain is not usable' };
  }
  return { store };
}

export async function openCredentialStore(
  mode: CredentialStoreMode,
  options: OpenStoreOptions,
): Promise<OpenedStore> {
  const fileStore = () =>
    new FileCredentialStore(options.filePath, {
      ...(options.platform === undefined ? {} : { platform: options.platform }),
    });
  if (mode === 'file') return { store: fileStore() };

  const result = await tryKeychain(options.loadKeyring ?? loadKeyring);
  if ('store' in result) return { store: result.store };
  if (mode === 'keychain') {
    const message = `credentialStore is "keychain" but ${result.reason}; set credentialStore to "auto" or "file"`;
    throw new ConfigError('CONFIG_INVALID', message, [{ path: 'credentialStore', message }]);
  }
  return { store: fileStore(), fallbackReason: result.reason };
}
