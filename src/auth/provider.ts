/**
 * Auth providers (SPEC §4). Each instance gets its own provider; credentials are never shared.
 */
import type { AuthMode } from '../config/schema.js';
import type { ResolvedAuth } from '../config/secrets.js';
import { createBasicAuth } from './basic.js';
import type { AuthContext } from './oauth-common.js';
import { createOAuthClientCredentialsAuth } from './oauth-client-credentials.js';
import { createOAuthPasswordAuth } from './oauth-password.js';

export interface AuthProvider {
  readonly mode: AuthMode;
  /** `per-user` only for `oauth_user`; every other mode acts as one shared account (SPEC §4.4). */
  readonly identity: 'shared' | 'per-user';
  /** The `Authorization` header value for the next request. */
  getAuthHeader(): Promise<string>;
  /**
   * Called once after a 401. Refreshes credentials if the mode can, and returns whether
   * the request may be retried. Basic auth never retries (account lockout).
   *
   * `rejectedHeader` is the `Authorization` value the failed request sent. OAuth providers use it
   * so that many concurrent 401s for the same token share one refresh, and a late 401 for a
   * token that has already been replaced just retries with the new one.
   */
  onUnauthorized(rejectedHeader?: string): Promise<boolean>;
}

/** Builds the provider for an instance's resolved auth settings. */
export function createAuthProvider(auth: ResolvedAuth, ctx: AuthContext): AuthProvider {
  switch (auth.mode) {
    case 'basic':
      return createBasicAuth(auth.username, auth.password);
    case 'oauth_password':
      return createOAuthPasswordAuth(auth, ctx);
    case 'oauth_client_credentials':
      return createOAuthClientCredentialsAuth(auth, ctx);
    case 'oauth_user':
      // Implemented in M6 (per-user PKCE).
      throw new Error(`auth mode ${auth.mode} is not implemented yet`);
  }
}
