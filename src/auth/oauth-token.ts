/**
 * The OAuth token endpoint (SPEC §4.1; SN-OAUTHPARAMS). `POST {url}/oauth_token.do` with an
 * `application/x-www-form-urlencoded` body; the client authenticates in the body
 * (`client_id`, `client_secret`), never with an `Authorization` header.
 *
 * The request goes through `SnClient` (fixed URL template, timeouts, no redirects). It is marked
 * idempotent: asking for a token twice is harmless, and the retry policy never repeats a request
 * that ServiceNow answered with 400/401, so a wrong password is sent once, not in a loop.
 */
import type { Dispatcher } from 'undici';
import * as z from 'zod/v4';
import type { AuthMode, Environment } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { registerSecret } from '../logging/redact.js';
import { SnClient } from '../sn/client.js';
import { SnError } from '../sn/errors.js';
import type { RetryPolicy } from '../sn/retry.js';
import { oauthTokenUrl } from '../sn/urls.js';

export interface TokenResponse {
  readonly accessToken: string;
  /** Issued by the password grant; the refresh grant returns only a new access token. */
  readonly refreshToken?: string;
  readonly expiresInSec: number;
}

export interface TokenEndpoint {
  /** Sends one token request. Rejected credentials raise `AUTH_FAILED` with `rejected: true`. */
  request(form: Readonly<Record<string, string>>): Promise<TokenResponse>;
}

export interface TokenEndpointOptions {
  readonly alias: string;
  readonly origin: string;
  readonly environment: Environment;
  readonly mode: AuthMode;
  readonly timeouts: { readonly readMs: number; readonly writeMs: number };
  readonly logger?: Logger;
  readonly dispatcher?: Dispatcher;
  readonly retryPolicy?: RetryPolicy;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
}

/** Upper bound on a token response; real ones are well under 8 KiB. */
const MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
/** Lifetimes outside this range are treated as malformed (SN-OAUTH default: 1800 s). */
const MAX_EXPIRES_IN_SEC = 366 * 24 * 3600;

const tokenSchema = z.object({
  access_token: z.string().min(1).max(16_384),
  refresh_token: z.string().min(1).max(16_384).optional(),
  // Documented as a number of seconds; accept a digit string too.
  expires_in: z.union([
    z.number(),
    z
      .string()
      .regex(/^\d{1,9}$/)
      .transform(Number),
  ]),
  token_type: z.string().optional(),
});

/** Marks an `SnError` as "the instance rejected these credentials" (not a network problem). */
export function isRejection(err: unknown): err is SnError {
  return err instanceof SnError && err.data?.['rejected'] === true;
}

/** Parses and checks a token response. Exported for tests. */
export function parseTokenResponse(body: unknown, alias: string): TokenResponse {
  const parsed = tokenSchema.safeParse(body);
  const malformed = () =>
    new SnError('SN_UNAVAILABLE', `Instance ${alias} returned an unexpected OAuth token response`);
  if (!parsed.success) throw malformed();
  const { access_token, refresh_token, expires_in, token_type } = parsed.data;
  if (!Number.isInteger(expires_in) || expires_in < 1 || expires_in > MAX_EXPIRES_IN_SEC) {
    throw malformed();
  }
  if (token_type !== undefined && token_type.toLowerCase() !== 'bearer') throw malformed();
  // Header-unsafe characters would break (or smuggle into) the Authorization header.
  if (!/^[\x21-\x7e]+$/.test(access_token)) throw malformed();
  registerSecret(access_token);
  if (refresh_token !== undefined) registerSecret(refresh_token);
  return {
    accessToken: access_token,
    ...(refresh_token === undefined ? {} : { refreshToken: refresh_token }),
    expiresInSec: expires_in,
  };
}

export function createTokenEndpoint(options: TokenEndpointOptions): TokenEndpoint {
  const client = new SnClient({
    alias: options.alias,
    origin: options.origin,
    environment: options.environment,
    // Token requests carry no Authorization header (`authenticate: false` below).
    auth: {
      mode: options.mode,
      identity: 'shared',
      getAuthHeader: () => Promise.reject(new Error('token requests are not authenticated')),
      onUnauthorized: () => Promise.resolve(false),
    },
    timeouts: options.timeouts,
    maxResponseBytes: MAX_TOKEN_RESPONSE_BYTES,
    ...(options.logger === undefined ? {} : { logger: options.logger }),
    ...(options.dispatcher === undefined ? {} : { dispatcher: options.dispatcher }),
    ...(options.retryPolicy === undefined ? {} : { retryPolicy: options.retryPolicy }),
    ...(options.sleep === undefined ? {} : { sleep: options.sleep }),
    ...(options.random === undefined ? {} : { random: options.random }),
  });
  const url = oauthTokenUrl(options.origin);

  return {
    async request(form) {
      let body: unknown;
      try {
        const res = await client.request('POST', url, {
          body: { form },
          authenticate: false,
          idempotent: true,
        });
        body = res.body;
      } catch (err) {
        if (err instanceof SnError && (err.httpStatus === 400 || err.httpStatus === 401)) {
          throw new SnError(
            'AUTH_FAILED',
            `Instance ${options.alias} rejected the OAuth token request`,
            {
              httpStatus: err.httpStatus,
              hint: 'Check the OAuth client ID/secret and the account. switchboard does not retry rejected logins (account lockout); restart it after fixing the credentials.',
              data: { rejected: true },
              cause: err,
            },
          );
        }
        throw err;
      }
      return parseTokenResponse(body, options.alias);
    },
  };
}
