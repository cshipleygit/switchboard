/**
 * `oauth_password` (SPEC §4.1–4.2): the configured user, `grant_type=password`, then
 * `grant_type=refresh_token` while the refresh token lasts (SN-OAUTH default: 100 days).
 *
 * Order of attempts when a new access token is needed:
 *   1. The refresh token (memory, else the credential store) → `refresh_token` grant.
 *      Rejected (expired/revoked) → forget it (and delete it from the store), go to 2.
 *      Any other failure (network, 5xx) is thrown as is; the password isn't tried instead.
 *   2. `password` grant. Rejected → latched: no further login attempts until restart.
 *
 * The stored refresh token is bound to the instance origin, client ID and username; a stored
 * token that doesn't match the current config is deleted, not used.
 */
import { registerSecret } from '../logging/redact.js';
import { refreshAccount } from './accounts.js';
import {
  describeError,
  latchedError,
  oauthProvider,
  requireClient,
  tokenEndpointFor,
  type AuthContext,
} from './oauth-common.js';
import { isRejection, type TokenResponse } from './oauth-token.js';
import type { AuthProvider } from './provider.js';
import { TokenCache } from './token-cache.js';

export interface PasswordCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
  readonly username: string;
  readonly password: string;
}

interface StoredRefresh {
  readonly v: 1;
  readonly origin: string;
  readonly clientId: string;
  readonly username: string;
  readonly refreshToken: string;
}

/** Parses a stored record; returns the token only if it belongs to this exact configuration. */
export function parseStoredRefresh(
  raw: string,
  expected: Omit<StoredRefresh, 'v' | 'refreshToken'>,
): string | null {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  const r = value as Partial<StoredRefresh> | null;
  if (
    r === null ||
    typeof r !== 'object' ||
    r.v !== 1 ||
    r.origin !== expected.origin ||
    r.clientId !== expected.clientId ||
    r.username !== expected.username ||
    typeof r.refreshToken !== 'string' ||
    r.refreshToken === ''
  ) {
    return null;
  }
  return r.refreshToken;
}

export function createOAuthPasswordAuth(
  creds: PasswordCredentials,
  ctx: AuthContext,
): AuthProvider {
  requireClient(creds.clientId, creds.clientSecret);
  if (creds.username === '') throw new Error('OAuth username must not be empty');
  if (creds.password === '') throw new Error('OAuth password must not be empty');
  registerSecret(creds.password);

  const endpoint = tokenEndpointFor('oauth_password', ctx);
  const account = refreshAccount(ctx.alias);
  const binding = { origin: ctx.origin, clientId: creds.clientId, username: creds.username };
  const store = ctx.store;
  let refreshToken: string | undefined;
  let storeLoaded = store === undefined;
  let rejected = false;

  const warn = (message: string, err: unknown) =>
    ctx.logger?.warn(message, { instance: ctx.alias, error: describeError(err) });

  async function loadStored(): Promise<void> {
    if (storeLoaded || store === undefined) return;
    storeLoaded = true;
    try {
      const raw = await store.get(account);
      if (raw === null) return;
      const token = parseStoredRefresh(raw, binding);
      if (token === null) {
        await store.delete(account);
        ctx.logger?.info('stored refresh token does not match the configuration; deleted it', {
          instance: ctx.alias,
        });
        return;
      }
      registerSecret(token);
      refreshToken = token;
    } catch (err) {
      warn('could not read the stored refresh token', err);
    }
  }

  async function save(token: string): Promise<void> {
    refreshToken = token;
    if (store === undefined) return;
    const record: StoredRefresh = { v: 1, ...binding, refreshToken: token };
    try {
      await store.set(account, JSON.stringify(record));
    } catch (err) {
      warn('could not store the refresh token; it is kept in memory only', err);
    }
  }

  async function forgetRefresh(): Promise<void> {
    refreshToken = undefined;
    if (store === undefined) return;
    try {
      await store.delete(account);
    } catch (err) {
      warn('could not delete the stored refresh token', err);
    }
  }

  async function viaRefreshToken(token: string): Promise<TokenResponse | null> {
    try {
      const res = await endpoint.request({
        grant_type: 'refresh_token',
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        refresh_token: token,
      });
      if (res.refreshToken !== undefined && res.refreshToken !== token) {
        await save(res.refreshToken);
      }
      return res;
    } catch (err) {
      if (!isRejection(err)) throw err;
      ctx.logger?.info('refresh token was rejected; signing in with the password grant', {
        instance: ctx.alias,
      });
      await forgetRefresh();
      return null;
    }
  }

  async function viaPassword(): Promise<TokenResponse> {
    try {
      const res = await endpoint.request({
        grant_type: 'password',
        client_id: creds.clientId,
        client_secret: creds.clientSecret,
        username: creds.username,
        password: creds.password,
      });
      if (res.refreshToken !== undefined) await save(res.refreshToken);
      return res;
    } catch (err) {
      if (isRejection(err)) rejected = true;
      throw err;
    }
  }

  const cache = new TokenCache({
    ...(ctx.now === undefined ? {} : { now: ctx.now }),
    fetchToken: async (reason) => {
      if (rejected) throw latchedError(ctx.alias);
      await loadStored();
      let grant: 'refresh_token' | 'password' = 'refresh_token';
      let res = refreshToken === undefined ? null : await viaRefreshToken(refreshToken);
      if (res === null) {
        grant = 'password';
        res = await viaPassword();
      }
      ctx.logger?.debug('oauth token obtained', { instance: ctx.alias, grant, reason });
      return res;
    },
  });
  return oauthProvider('oauth_password', cache);
}
