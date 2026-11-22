/**
 * Secret references (SPEC §3.2, §12.2).
 *
 * A secret field in the config holds a *reference*, never the secret itself:
 *   - `env:<VAR>`          read from the process environment
 *   - `keychain:<account>` read from the OS keychain (service `switchboard`)
 *
 * Every value resolved for a secret field is registered with the redactor so
 * that it is scrubbed from logs and errors wherever it appears.
 */
import { registerSecret } from '../logging/redact.js';
import { ConfigError } from './errors.js';
import type { AuthConfig } from './schema.js';

export type SecretRef =
  | { readonly kind: 'env'; readonly name: string }
  | { readonly kind: 'keychain'; readonly account: string };

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const KEYCHAIN_ACCOUNT = /^[A-Za-z0-9._@:-]{1,128}$/;

/** Parses a reference string. Returns `null` for anything that isn't a well-formed reference. */
export function parseSecretRef(value: string): SecretRef | null {
  if (value.startsWith('env:')) {
    const name = value.slice(4);
    return ENV_NAME.test(name) ? { kind: 'env', name } : null;
  }
  if (value.startsWith('keychain:')) {
    const account = value.slice(9);
    return KEYCHAIN_ACCOUNT.test(account) ? { kind: 'keychain', account } : null;
  }
  return null;
}

/**
 * Classifies a string found in a secret field:
 * `ref` (valid reference), `malformed` (looks like a reference but isn't valid),
 * or `inline` (a literal value, which is rejected as `CONFIG_INLINE_SECRET`).
 */
export function classifySecretString(value: string): 'ref' | 'malformed' | 'inline' {
  if (parseSecretRef(value) !== null) return 'ref';
  if (value.startsWith('env:') || value.startsWith('keychain:')) return 'malformed';
  return 'inline';
}

/** Describes a reference without revealing anything secret (the variable or account name only). */
export function describeSecretRef(ref: SecretRef): string {
  return ref.kind === 'env'
    ? `environment variable ${ref.name}`
    : `keychain account ${ref.account}`;
}

/** Reads keychain entries. Implemented by `auth/keychain.ts` (M5); absent until then. */
export interface KeychainReader {
  /** Returns the stored value, or `null` if there is no entry. */
  get(account: string): Promise<string | null>;
}

export interface SecretResolverOptions {
  /** Environment to read `env:` references from. Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Keychain backend. Without one, `keychain:` references fail to resolve. */
  readonly keychain?: KeychainReader;
}

export interface ResolveOptions {
  /**
   * When true (the default), the resolved value is registered with the redactor.
   * Pass false only for non-secret identifiers such as a username or client ID.
   */
  readonly sensitive?: boolean;
}

export class SecretResolver {
  readonly #env: NodeJS.ProcessEnv;
  readonly #keychain: KeychainReader | undefined;

  constructor(options: SecretResolverOptions = {}) {
    this.#env = options.env ?? process.env;
    this.#keychain = options.keychain;
  }

  /**
   * Resolves a reference string to its value.
   * Errors name the JSON path and the variable/account, never a value.
   */
  async resolve(
    reference: string,
    jsonPath: string,
    options: ResolveOptions = {},
  ): Promise<string> {
    const ref = parseSecretRef(reference);
    if (ref === null) {
      throw new ConfigError('CONFIG_INVALID', `${jsonPath}: not a valid secret reference`, [
        {
          path: jsonPath,
          message: 'not a valid secret reference; use env:<VAR> or keychain:<account>',
        },
      ]);
    }
    const value = await this.#lookup(ref);
    if (value === null || value === '') {
      const message = `${describeSecretRef(ref)} is not set or empty`;
      throw new ConfigError('CONFIG_SECRET_UNRESOLVED', `${jsonPath}: ${message}`, [
        { path: jsonPath, message },
      ]);
    }
    if (options.sensitive !== false) registerSecret(value);
    return value;
  }

  async #lookup(ref: SecretRef): Promise<string | null> {
    if (ref.kind === 'env') return this.#env[ref.name] ?? null;
    if (this.#keychain === undefined) {
      throw new ConfigError(
        'CONFIG_SECRET_UNRESOLVED',
        `${describeSecretRef(ref)}: the OS keychain is not available`,
      );
    }
    return this.#keychain.get(ref.account);
  }
}

/**
 * Resolves a field that may hold either a literal (non-secret) value or a reference,
 * e.g. `username` or `clientId`. Literals are returned unchanged and never registered.
 */
export async function resolveMaybeRef(
  resolver: SecretResolver,
  value: string,
  jsonPath: string,
): Promise<string> {
  return classifySecretString(value) === 'inline'
    ? value
    : resolver.resolve(value, jsonPath, { sensitive: false });
}

// ---------------------------------------------------------------------------
// Auth credentials

/** Auth settings with every reference replaced by its value. Hold in memory only. */
export type ResolvedAuth =
  | { readonly mode: 'basic'; readonly username: string; readonly password: string }
  | {
      readonly mode: 'oauth_password';
      readonly clientId: string;
      readonly clientSecret: string;
      readonly username: string;
      readonly password: string;
    }
  | {
      readonly mode: 'oauth_client_credentials';
      readonly clientId: string;
      readonly clientSecret: string;
    }
  | {
      readonly mode: 'oauth_user';
      readonly clientId: string;
      readonly clientSecret?: string;
      readonly redirectPort: number;
    };

/** Resolves an instance's auth references. Secret values are registered with the redactor. */
export async function resolveAuth(
  auth: AuthConfig,
  alias: string,
  resolver: SecretResolver,
): Promise<ResolvedAuth> {
  const at = (field: string) => `instances.${alias}.auth.${field}`;
  switch (auth.mode) {
    case 'basic':
      return {
        mode: auth.mode,
        username: await resolveMaybeRef(resolver, auth.username, at('username')),
        password: await resolver.resolve(auth.password, at('password')),
      };
    case 'oauth_password':
      return {
        mode: auth.mode,
        clientId: await resolveMaybeRef(resolver, auth.clientId, at('clientId')),
        clientSecret: await resolver.resolve(auth.clientSecret, at('clientSecret')),
        username: await resolveMaybeRef(resolver, auth.username, at('username')),
        password: await resolver.resolve(auth.password, at('password')),
      };
    case 'oauth_client_credentials':
      return {
        mode: auth.mode,
        clientId: await resolveMaybeRef(resolver, auth.clientId, at('clientId')),
        clientSecret: await resolver.resolve(auth.clientSecret, at('clientSecret')),
      };
    case 'oauth_user': {
      const clientId = await resolveMaybeRef(resolver, auth.clientId, at('clientId'));
      return auth.clientSecret === undefined
        ? { mode: auth.mode, clientId, redirectPort: auth.redirectPort }
        : {
            mode: auth.mode,
            clientId,
            clientSecret: await resolver.resolve(auth.clientSecret, at('clientSecret')),
            redirectPort: auth.redirectPort,
          };
    }
  }
}
