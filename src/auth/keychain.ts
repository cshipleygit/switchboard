/**
 * OS keychain store via `@napi-rs/keyring` (an optionalDependency, SPEC §2.1). Entries use
 * service `switchboard` and the account name (e.g. `<alias>:refresh`).
 *
 * The module is imported lazily and its shape is checked, so a missing or broken native build
 * means "no keychain", never a crash.
 */
import { assertAccount } from './accounts.js';
import type { CredentialStore } from './credential-store.js';

/** The part of `@napi-rs/keyring`'s `AsyncEntry` that switchboard uses. */
export interface KeyringEntry {
  getPassword(): Promise<string | null>;
  setPassword(password: string): Promise<void>;
  deletePassword(): Promise<boolean>;
}

export interface KeyringModule {
  readonly AsyncEntry: new (service: string, account: string) => KeyringEntry;
}

const KEYRING_PACKAGE = '@napi-rs/keyring';

function isKeyringModule(value: unknown): value is KeyringModule {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { AsyncEntry?: unknown }).AsyncEntry === 'function'
  );
}

/** Imports the keyring module, or returns null if it isn't installed or doesn't load. */
export async function loadKeyring(
  importer: (specifier: string) => Promise<unknown> = (s) => import(s),
): Promise<KeyringModule | null> {
  try {
    // A variable specifier keeps TypeScript from requiring the optional package at build time.
    const mod = await importer(KEYRING_PACKAGE);
    if (isKeyringModule(mod)) return mod;
    const fallback = (mod as { default?: unknown } | null)?.default;
    return isKeyringModule(fallback) ? fallback : null;
  } catch {
    return null;
  }
}

export class KeychainCredentialStore implements CredentialStore {
  readonly kind = 'keychain' as const;
  readonly #mod: KeyringModule;
  readonly #service: string;

  constructor(mod: KeyringModule, service: string) {
    this.#mod = mod;
    this.#service = service;
  }

  #entry(account: string): KeyringEntry {
    assertAccount(account);
    return new this.#mod.AsyncEntry(this.#service, account);
  }

  async get(account: string): Promise<string | null> {
    const value = await this.#entry(account).getPassword();
    return value === '' ? null : value;
  }

  async set(account: string, value: string): Promise<void> {
    if (value === '') throw new Error('refusing to store an empty credential');
    await this.#entry(account).setPassword(value);
  }

  async delete(account: string): Promise<boolean> {
    return this.#entry(account).deletePassword();
  }
}
