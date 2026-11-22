/**
 * `oauth_client_credentials` (SPEC §4.1). The OAuth application's mapped "OAuth Application User"
 * is the identity. Needs the instance property
 * `glide.oauth.inbound.client.credential.grant_type.enabled = true`. No refresh token: a new
 * access token is requested on expiry (SPEC §4.2).
 */
import { isRejection } from './oauth-token.js';
import {
  latchedError,
  oauthProvider,
  requireClient,
  tokenEndpointFor,
  type AuthContext,
} from './oauth-common.js';
import type { AuthProvider } from './provider.js';
import { TokenCache } from './token-cache.js';

export interface ClientCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

export function createOAuthClientCredentialsAuth(
  creds: ClientCredentials,
  ctx: AuthContext,
): AuthProvider {
  requireClient(creds.clientId, creds.clientSecret);
  const endpoint = tokenEndpointFor('oauth_client_credentials', ctx);
  let rejected = false;

  const cache = new TokenCache({
    ...(ctx.now === undefined ? {} : { now: ctx.now }),
    fetchToken: async (reason) => {
      if (rejected) throw latchedError(ctx.alias);
      try {
        const token = await endpoint.request({
          grant_type: 'client_credentials',
          client_id: creds.clientId,
          client_secret: creds.clientSecret,
        });
        ctx.logger?.debug('oauth token obtained', {
          instance: ctx.alias,
          grant: 'client_credentials',
          reason,
        });
        return token;
      } catch (err) {
        if (isRejection(err)) rejected = true;
        throw err;
      }
    },
  });
  return oauthProvider('oauth_client_credentials', cache);
}
