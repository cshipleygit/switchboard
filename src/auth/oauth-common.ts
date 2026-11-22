/**
 * Pieces shared by the OAuth providers (SPEC §4.1–4.2).
 */
import type { Dispatcher } from 'undici';
import type { AuthMode, Environment } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { registerSecret } from '../logging/redact.js';
import { SnError } from '../sn/errors.js';
import type { RetryPolicy } from '../sn/retry.js';
import type { CredentialStore } from './credential-store.js';
import { createTokenEndpoint, type TokenEndpoint } from './oauth-token.js';
import type { AuthProvider } from './provider.js';
import { TokenCache } from './token-cache.js';

/** Everything a provider needs besides its credentials. */
export interface AuthContext {
  readonly alias: string;
  readonly origin: string;
  readonly environment: Environment;
  readonly timeouts: { readonly readMs: number; readonly writeMs: number };
  /** Where refresh tokens are kept. Without one they live in memory only. */
  readonly store?: CredentialStore;
  readonly logger?: Logger;
  readonly dispatcher?: Dispatcher;
  readonly retryPolicy?: RetryPolicy;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
}

export function tokenEndpointFor(mode: AuthMode, ctx: AuthContext): TokenEndpoint {
  return createTokenEndpoint({
    alias: ctx.alias,
    origin: ctx.origin,
    environment: ctx.environment,
    mode,
    timeouts: ctx.timeouts,
    ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
    ...(ctx.dispatcher === undefined ? {} : { dispatcher: ctx.dispatcher }),
    ...(ctx.retryPolicy === undefined ? {} : { retryPolicy: ctx.retryPolicy }),
    ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
    ...(ctx.random === undefined ? {} : { random: ctx.random }),
  });
}

export function requireClient(clientId: string, clientSecret: string): void {
  if (clientId === '') throw new Error('OAuth clientId must not be empty');
  if (clientSecret === '') throw new Error('OAuth clientSecret must not be empty');
  registerSecret(clientSecret);
}

/**
 * Once the instance rejects the primary credentials (password or client secret), the provider
 * stops asking: every later call fails fast with this error until switchboard restarts. This is
 * what keeps a wrong password from being sent on every tool call (account lockout).
 */
export function latchedError(alias: string): SnError {
  return new SnError(
    'AUTH_FAILED',
    `An earlier OAuth login for instance ${alias} was rejected; switchboard will not try again`,
    { hint: 'Fix the credentials, then restart switchboard.' },
  );
}

export function oauthProvider(mode: AuthMode, cache: TokenCache): AuthProvider {
  return {
    mode,
    identity: 'shared',
    getAuthHeader: () => cache.getAuthHeader(),
    onUnauthorized: (rejected) => cache.onUnauthorized(rejected),
  };
}

/** A short, secret-free description of an unexpected error for a warning log line. */
export function describeError(err: unknown): string {
  return err instanceof Error ? err.message : 'unknown error';
}
