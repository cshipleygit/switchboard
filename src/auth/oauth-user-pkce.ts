/**
 * `oauth_user` (SPEC §4.1, §4.3, §4.4): per-user OAuth with the authorization code grant and
 * PKCE (RFC 7636, S256). The person signs in to ServiceNow in their own browser; switchboard
 * never sees their password.
 *
 * Two halves:
 *   - `loginWithBrowser` (used by `switchboard login <alias>`): state + PKCE pair, a one-shot
 *     loopback listener on `127.0.0.1:<redirectPort>/callback`, the browser at `oauth_auth.do`,
 *     then the code exchange at `oauth_token.do`. The refresh token goes to the credential store.
 *   - `createOAuthUserAuth` (used by the server): turns the stored refresh token into access
 *     tokens. It never opens a browser; without a usable refresh token it fails with
 *     `AUTH_REQUIRED` telling the user to run `switchboard login <alias>`.
 *
 * PDI facts (Australia Patch 7, `sys_dictionary` / `sys_documentation`, 2026-11-22): the OAuth
 * entity has `public_client` ("Public Client": PKCE in the authorization flow), `use_pkce`
 * ("Always use PKCE"), `code_challenge_method` (default S256) and `auth_code_lifespan`
 * (default 60 s). `glide.oauth.state.parameter.required` is true; the docs say the state value
 * must not contain special characters, so it is hex.
 */
import { createHash, randomBytes as nodeRandomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { registerSecret, unregisterSecret } from '../logging/redact.js';
import { SnClient } from '../sn/client.js';
import { SnError } from '../sn/errors.js';
import { oauthAuthorizeUrl, oauthRevokeUrl } from '../sn/urls.js';
import { refreshAccount } from './accounts.js';
import type { CredentialStore } from './credential-store.js';
import { describeError, tokenEndpointFor, type AuthContext } from './oauth-common.js';
import { isRejection, type TokenEndpoint, type TokenResponse } from './oauth-token.js';
import type { AuthProvider } from './provider.js';
import { TokenCache } from './token-cache.js';

export interface UserCredentials {
  readonly clientId: string;
  /** Only for confidential clients; a public PKCE client sends none. */
  readonly clientSecret?: string;
  readonly redirectPort: number;
}

export type RandomBytes = (size: number) => Buffer;

/** SPEC §4.3: the login waits at most 5 minutes for the browser. */
export const LOGIN_TIMEOUT_MS = 5 * 60_000;
export const CALLBACK_PATH = '/callback';
const LOOPBACK_HOST = '127.0.0.1';

// ---------------------------------------------------------------------------
// Errors

export type LoginErrorCode =
  | 'LOGIN_TIMEOUT'
  | 'LOGIN_ABORTED'
  | 'LOGIN_PORT_IN_USE'
  | 'LOGIN_STATE_MISMATCH'
  | 'LOGIN_DENIED'
  | 'LOGIN_BAD_CALLBACK'
  | 'LOGIN_NO_REFRESH_TOKEN'
  | 'LOGIN_STORE_FAILED';

/** A failed `switchboard login`. Messages and hints never contain a secret. */
export class LoginError extends Error {
  readonly code: LoginErrorCode;
  readonly hint: string | undefined;

  constructor(code: LoginErrorCode, message: string, hint?: string) {
    super(message);
    this.name = 'LoginError';
    this.code = code;
    this.hint = hint;
  }
}

/** The tool error for "this instance needs `switchboard login`" (SPEC §4.2). */
export function authRequiredError(alias: string, reason: string): SnError {
  return new SnError('AUTH_REQUIRED', `Instance ${alias} needs a per-user sign-in: ${reason}`, {
    hint: `Run "switchboard login ${alias}" in a terminal, then retry. switchboard never opens a browser from a tool call.`,
  });
}

// ---------------------------------------------------------------------------
// PKCE, state and the authorize URL

function base64url(buf: Buffer): string {
  return buf.toString('base64url');
}

/** `BASE64URL(SHA256(ASCII(verifier)))` (RFC 7636 §4.2, S256). */
export function codeChallenge(verifier: string): string {
  return base64url(createHash('sha256').update(verifier, 'ascii').digest());
}

export interface PkcePair {
  readonly verifier: string;
  readonly challenge: string;
}

/** 32 random bytes → a 43-character verifier (RFC 7636 §4.1: 43–128 unreserved characters). */
export function createPkcePair(randomBytes: RandomBytes = nodeRandomBytes): PkcePair {
  const verifier = base64url(randomBytes(32));
  return { verifier, challenge: codeChallenge(verifier) };
}

/** 16 random bytes as 32 hex characters (ServiceNow: no special characters in `state`). */
export function createState(randomBytes: RandomBytes = nodeRandomBytes): string {
  return randomBytes(16).toString('hex');
}

export function redirectUriFor(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}${CALLBACK_PATH}`;
}

export interface AuthorizeParams {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly state: string;
  readonly challenge: string;
}

export function authorizeUrl(origin: string, p: AuthorizeParams): string {
  return oauthAuthorizeUrl(origin, {
    response_type: 'code',
    client_id: p.clientId,
    redirect_uri: p.redirectUri,
    state: p.state,
    code_challenge: p.challenge,
    code_challenge_method: 'S256',
  }).href;
}

/**
 * True when a URL is safe to hand to the OS browser launcher: an https URL made only of
 * characters that need no quoting anywhere (no quotes, spaces, `$`, backticks, parentheses …).
 * Anything else is printed for the user to open by hand instead.
 */
export function isBrowserSafeUrl(url: string): boolean {
  return /^https:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/[A-Za-z0-9\-._~%/?&=]*$/.test(url);
}

// ---------------------------------------------------------------------------
// Loopback callback listener

export interface CallbackOptions {
  /** 0 picks a free port (tests). */
  readonly port: number;
  readonly state: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CallbackListener {
  /** `http://127.0.0.1:<port>/callback`, with the port actually bound. */
  readonly redirectUri: string;
  /** The authorization code. Rejects with a `LoginError`. The listener is closed either way. */
  readonly code: Promise<string>;
  /** Stops waiting (rejects `code` with LOGIN_ABORTED if still pending) and closes. */
  close(): Promise<void>;
}

const PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  Connection: 'close',
} as const;

/** Fixed pages: nothing from the request is ever echoed into them. */
function page(title: string, text: string): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${text}</p></body></html>`;
}

const PAGE_OK = page('Signed in', 'switchboard is signed in. You can close this tab.');
const PAGE_FAILED = page(
  'Sign-in failed',
  'switchboard could not complete the sign-in. See the terminal for details.',
);

function sameSecret(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/** The single value of a query parameter; duplicates count as malformed. */
function single(params: URLSearchParams, name: string): string | undefined | null {
  const all = params.getAll(name);
  if (all.length > 1) return null;
  return all[0];
}

/** Keeps only a short, printable, harmless excerpt of an OAuth `error` value for the terminal. */
function oauthErrorCode(value: string): string {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(value) ? value : 'unrecognised_error';
}

function listen(server: Server, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: NodeJS.ErrnoException) => {
      server.off('listening', onListening);
      if (err.code === 'EADDRINUSE' || err.code === 'EACCES') {
        reject(
          new LoginError(
            'LOGIN_PORT_IN_USE',
            `Cannot listen on ${LOOPBACK_HOST}:${port} for the sign-in callback (${err.code})`,
            'Close the program using that port, or set auth.redirectPort to a free port and change the Redirect URL on the OAuth entity to match.',
          ),
        );
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      server.off('error', onError);
      resolve((server.address() as AddressInfo).port);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen({ port, host: LOOPBACK_HOST, exclusive: true });
  });
}

/**
 * Starts the one-shot listener. Only `GET /callback` with the exact `Host` counts; other paths get
 * a 404 and the wait goes on. A callback with a missing or wrong `state` ends the login (it may be
 * forged), as does an OAuth `error`.
 */
export async function listenForCallback(options: CallbackOptions): Promise<CallbackListener> {
  let settle: ((result: { code: string } | { error: LoginError }) => void) | undefined;
  const code = new Promise<string>((resolve, reject) => {
    settle = (result) => {
      settle = undefined;
      if ('code' in result) resolve(result.code);
      else reject(result.error);
    };
  });

  let expectedHost = '';
  /** True once a callback has been accepted or refused; later ones get 410. */
  let answered = false;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const reply = (status: number, body: string, after?: () => void) => {
      res.writeHead(status, PAGE_HEADERS);
      // Settle only once the page is flushed, so closing the listener can't cut it off.
      res.end(body, after);
    };
    if (req.method !== 'GET') return reply(405, PAGE_FAILED);
    // DNS-rebinding guard: the browser was sent to exactly this host and port.
    if (req.headers.host !== expectedHost) return reply(400, PAGE_FAILED);
    const url = new URL(req.url ?? '/', `http://${expectedHost}`);
    if (url.pathname !== CALLBACK_PATH) return reply(404, page('Not found', 'Not found.'));
    if (answered || settle === undefined) return reply(410, PAGE_FAILED);
    answered = true;

    const fail = (error: LoginError) => reply(400, PAGE_FAILED, () => settle?.({ error }));
    const state = single(url.searchParams, 'state');
    if (state === undefined || state === null || !sameSecret(state, options.state)) {
      return fail(
        new LoginError(
          'LOGIN_STATE_MISMATCH',
          'The sign-in callback carried a missing or wrong state value; the login was stopped',
          'Run the login again. If this repeats, another program may be answering on the callback port.',
        ),
      );
    }
    const error = single(url.searchParams, 'error');
    if (error !== undefined) {
      return fail(
        new LoginError(
          'LOGIN_DENIED',
          `ServiceNow did not authorise the sign-in (error: ${oauthErrorCode(error ?? '')})`,
          'Choose "Allow" on the consent page. Check that the OAuth entity is active, its Redirect URL matches, and Public Client is checked (or configure auth.clientSecret).',
        ),
      );
    }
    const value = single(url.searchParams, 'code');
    if (value === undefined || value === null || !/^[\x21-\x7e]{1,4096}$/.test(value)) {
      return fail(new LoginError('LOGIN_BAD_CALLBACK', 'The sign-in callback had no usable code'));
    }
    reply(200, PAGE_OK, () => settle?.({ code: value }));
  });

  const port = await listen(server, options.port);
  expectedHost = `${LOOPBACK_HOST}:${port}`;

  let closed: Promise<void> | undefined;
  const close = (): Promise<void> => {
    closed ??= new Promise<void>((resolve) => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      server.close(() => resolve());
      server.closeAllConnections();
    });
    return closed;
  };

  const timeoutMs = options.timeoutMs ?? LOGIN_TIMEOUT_MS;
  const timer = setTimeout(() => {
    settle?.({
      error: new LoginError(
        'LOGIN_TIMEOUT',
        `No sign-in arrived within ${Math.round(timeoutMs / 1000)} seconds`,
        'Run the login again and finish signing in in the browser.',
      ),
    });
  }, timeoutMs);
  const onAbort = () =>
    settle?.({ error: new LoginError('LOGIN_ABORTED', 'The login was cancelled') });
  if (options.signal?.aborted === true) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });

  // Close as soon as the outcome is known; keep the promise observed for close() callers.
  code.then(close, close);

  return {
    redirectUri: redirectUriFor(port),
    code,
    close: () => {
      onAbort();
      return close();
    },
  };
}

// ---------------------------------------------------------------------------
// Code exchange

export interface CodeExchange {
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly code: string;
  readonly verifier: string;
  readonly redirectUri: string;
}

export async function exchangeCode(
  endpoint: TokenEndpoint,
  x: CodeExchange,
): Promise<TokenResponse & { readonly refreshToken: string }> {
  registerSecret(x.code);
  registerSecret(x.verifier);
  try {
    const res = await endpoint.request({
      grant_type: 'authorization_code',
      code: x.code,
      redirect_uri: x.redirectUri,
      client_id: x.clientId,
      code_verifier: x.verifier,
      ...(x.clientSecret === undefined ? {} : { client_secret: x.clientSecret }),
    });
    if (res.refreshToken === undefined) {
      throw new LoginError(
        'LOGIN_NO_REFRESH_TOKEN',
        'The instance issued no refresh token, so the sign-in cannot be kept',
        'Check the Refresh Token Lifespan on the OAuth entity.',
      );
    }
    return { ...res, refreshToken: res.refreshToken };
  } catch (err) {
    if (isRejection(err)) {
      throw new SnError('AUTH_FAILED', 'The instance rejected the authorization code exchange', {
        ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }),
        hint:
          x.clientSecret === undefined
            ? `Check that the OAuth entity has "Public Client" checked (no secret is sent), and that its Redirect URL is exactly ${x.redirectUri}. Otherwise set auth.clientSecret.`
            : `Check auth.clientSecret and that the OAuth entity's Redirect URL is exactly ${x.redirectUri}.`,
        cause: err,
      });
    }
    throw err;
  } finally {
    unregisterSecret(x.code);
    unregisterSecret(x.verifier);
  }
}

// ---------------------------------------------------------------------------
// Stored refresh token

interface StoredUserToken {
  readonly v: 1;
  readonly mode: 'oauth_user';
  readonly origin: string;
  readonly clientId: string;
  readonly refreshToken: string;
}

export function serializeStoredUserToken(
  binding: { readonly origin: string; readonly clientId: string },
  refreshToken: string,
): string {
  const record: StoredUserToken = { v: 1, mode: 'oauth_user', ...binding, refreshToken };
  return JSON.stringify(record);
}

function parseRecord(raw: string): Partial<StoredUserToken> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return value !== null && typeof value === 'object' ? (value as Partial<StoredUserToken>) : null;
  } catch {
    return null;
  }
}

/** The refresh token, only if the record belongs to this exact origin and client. */
export function parseStoredUserToken(
  raw: string,
  expected: { readonly origin: string; readonly clientId: string },
): string | null {
  const r = parseRecord(raw);
  if (
    r === null ||
    r.v !== 1 ||
    r.mode !== 'oauth_user' ||
    r.origin !== expected.origin ||
    r.clientId !== expected.clientId ||
    typeof r.refreshToken !== 'string' ||
    r.refreshToken === ''
  ) {
    return null;
  }
  return r.refreshToken;
}

// ---------------------------------------------------------------------------
// Login (CLI side)

export interface LoginOptions {
  readonly creds: UserCredentials;
  readonly ctx: AuthContext & { readonly store: CredentialStore };
  /**
   * Opens the system browser. Omit it to only show the URL (`--no-browser`). A failure is not
   * fatal: the URL is shown either way.
   */
  readonly openBrowser?: (url: string) => Promise<void>;
  /** Shows the authorize URL to the user (always called, before the browser opens). */
  readonly showUrl: (url: string, opened: 'auto' | 'manual') => void;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly randomBytes?: RandomBytes;
}

export interface LoginResult {
  /** For an immediate identity check; it is not stored. */
  readonly accessToken: string;
  readonly expiresInSec: number;
  readonly store: CredentialStore['kind'];
}

export async function loginWithBrowser(options: LoginOptions): Promise<LoginResult> {
  const { creds, ctx } = options;
  if (creds.clientId === '') throw new Error('OAuth clientId must not be empty');
  if (creds.clientSecret !== undefined) {
    if (creds.clientSecret === '') throw new Error('OAuth clientSecret must not be empty');
    registerSecret(creds.clientSecret);
  }
  const state = createState(options.randomBytes);
  const pkce = createPkcePair(options.randomBytes);

  const listener = await listenForCallback({
    port: creds.redirectPort,
    state,
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    ...(options.signal === undefined ? {} : { signal: options.signal }),
  });
  try {
    const url = authorizeUrl(ctx.origin, {
      clientId: creds.clientId,
      redirectUri: listener.redirectUri,
      state,
      challenge: pkce.challenge,
    });
    const openBrowser = options.openBrowser;
    const auto = openBrowser !== undefined && isBrowserSafeUrl(url);
    options.showUrl(url, auto ? 'auto' : 'manual');
    if (auto) {
      try {
        await openBrowser(url);
      } catch (err) {
        ctx.logger?.warn('could not open a browser; open the URL shown above by hand', {
          instance: ctx.alias,
          error: describeError(err),
        });
      }
    }
    const code = await listener.code;
    const tokens = await exchangeCode(tokenEndpointFor('oauth_user', ctx), {
      clientId: creds.clientId,
      ...(creds.clientSecret === undefined ? {} : { clientSecret: creds.clientSecret }),
      code,
      verifier: pkce.verifier,
      redirectUri: listener.redirectUri,
    });
    try {
      await ctx.store.set(
        refreshAccount(ctx.alias),
        serializeStoredUserToken(
          { origin: ctx.origin, clientId: creds.clientId },
          tokens.refreshToken,
        ),
      );
    } catch (err) {
      throw new LoginError(
        'LOGIN_STORE_FAILED',
        `Signed in, but the refresh token could not be stored (${describeError(err)})`,
        'Check the credentialStore setting; "file" stores it in credentials.json.',
      );
    }
    return {
      accessToken: tokens.accessToken,
      expiresInSec: tokens.expiresInSec,
      store: ctx.store.kind,
    };
  } finally {
    await listener.close();
  }
}

// ---------------------------------------------------------------------------
// Logout (CLI side)

export interface LogoutResult {
  /** Whether a stored sign-in existed and was deleted. */
  readonly removed: boolean;
  /** `skipped`: nothing to revoke, revocation not requested, or the record is for another origin. */
  readonly revoked: 'yes' | 'failed' | 'skipped';
}

/**
 * Deletes the alias's stored refresh token (any auth mode) and, when asked, first revokes it on
 * the instance (`oauth_revoke_token.do`). A token is only ever sent to the origin it came from.
 */
export async function logout(
  ctx: AuthContext & { readonly store: CredentialStore },
  options: { readonly revoke: boolean },
): Promise<LogoutResult> {
  const account = refreshAccount(ctx.alias);
  const raw = await ctx.store.get(account);
  if (raw === null) return { removed: false, revoked: 'skipped' };

  let revoked: LogoutResult['revoked'] = 'skipped';
  const record = parseRecord(raw);
  const token = record?.refreshToken;
  if (
    options.revoke &&
    record?.v === 1 &&
    record.origin === ctx.origin &&
    typeof token === 'string' &&
    token !== ''
  ) {
    registerSecret(token);
    try {
      const client = new SnClient({
        alias: ctx.alias,
        origin: ctx.origin,
        environment: ctx.environment,
        auth: {
          mode: 'oauth_user',
          identity: 'per-user',
          getAuthHeader: () => Promise.reject(new Error('revocation is not authenticated')),
          onUnauthorized: () => Promise.resolve(false),
        },
        timeouts: ctx.timeouts,
        maxResponseBytes: 256 * 1024,
        ...(ctx.logger === undefined ? {} : { logger: ctx.logger }),
        ...(ctx.dispatcher === undefined ? {} : { dispatcher: ctx.dispatcher }),
        ...(ctx.retryPolicy === undefined ? {} : { retryPolicy: ctx.retryPolicy }),
        ...(ctx.sleep === undefined ? {} : { sleep: ctx.sleep }),
        ...(ctx.random === undefined ? {} : { random: ctx.random }),
      });
      await client.request('GET', oauthRevokeUrl(ctx.origin, token), {
        authenticate: false,
        responseType: 'binary',
      });
      revoked = 'yes';
    } catch (err) {
      revoked = 'failed';
      ctx.logger?.warn('could not revoke the refresh token on the instance', {
        instance: ctx.alias,
        error: describeError(err),
      });
    }
  }
  await ctx.store.delete(account);
  if (typeof token === 'string') unregisterSecret(token);
  return { removed: true, revoked };
}

// ---------------------------------------------------------------------------
// Provider (server side)

/**
 * The per-user provider. Access tokens come from the stored refresh token. When there is none,
 * or the instance rejects it, the call fails with `AUTH_REQUIRED`. The store is re-read whenever
 * no token is held, so a `switchboard login` run while the server is up takes effect on the next
 * call without a restart.
 */
export function createOAuthUserAuth(creds: UserCredentials, ctx: AuthContext): AuthProvider {
  if (creds.clientId === '') throw new Error('OAuth clientId must not be empty');
  if (creds.clientSecret !== undefined) {
    if (creds.clientSecret === '') throw new Error('OAuth clientSecret must not be empty');
    registerSecret(creds.clientSecret);
  }
  const endpoint = tokenEndpointFor('oauth_user', ctx);
  const account = refreshAccount(ctx.alias);
  const binding = { origin: ctx.origin, clientId: creds.clientId };
  const store = ctx.store;
  let refreshToken: string | undefined;

  const warn = (message: string, err: unknown) =>
    ctx.logger?.warn(message, { instance: ctx.alias, error: describeError(err) });

  /** The stored token for this configuration; a record for another one is deleted. */
  async function readStored(): Promise<string | null> {
    if (store === undefined) return null;
    let raw: string | null;
    try {
      raw = await store.get(account);
    } catch (err) {
      warn('could not read the stored per-user sign-in', err);
      return null;
    }
    if (raw === null) return null;
    const token = parseStoredUserToken(raw, binding);
    if (token === null) {
      await deleteStored();
      ctx.logger?.info('stored sign-in does not match the configuration; deleted it', {
        instance: ctx.alias,
      });
      return null;
    }
    registerSecret(token);
    return token;
  }

  async function deleteStored(): Promise<void> {
    if (store === undefined) return;
    try {
      await store.delete(account);
    } catch (err) {
      warn('could not delete the stored per-user sign-in', err);
    }
  }

  async function save(token: string): Promise<void> {
    refreshToken = token;
    if (store === undefined) return;
    try {
      await store.set(account, serializeStoredUserToken(binding, token));
    } catch (err) {
      warn('could not store the new refresh token; it is kept in memory only', err);
    }
  }

  /** One refresh grant. `null` when the instance rejected the token. */
  async function viaRefreshToken(token: string): Promise<TokenResponse | null> {
    try {
      const res = await endpoint.request({
        grant_type: 'refresh_token',
        client_id: creds.clientId,
        ...(creds.clientSecret === undefined ? {} : { client_secret: creds.clientSecret }),
        refresh_token: token,
      });
      if (res.refreshToken !== undefined && res.refreshToken !== token) {
        await save(res.refreshToken);
      }
      return res;
    } catch (err) {
      if (isRejection(err)) return null;
      throw err;
    }
  }

  const cache = new TokenCache({
    ...(ctx.now === undefined ? {} : { now: ctx.now }),
    fetchToken: async (reason) => {
      const held = refreshToken ?? (await readStored());
      if (held === null) throw authRequiredError(ctx.alias, 'nobody is signed in');
      refreshToken = held;

      let res = await viaRefreshToken(held);
      if (res === null) {
        refreshToken = undefined;
        unregisterSecret(held);
        // A newer `switchboard login` may have replaced the stored token meanwhile.
        const stored = await readStored();
        if (stored !== null && stored !== held) {
          refreshToken = stored;
          res = await viaRefreshToken(stored);
          if (res === null) refreshToken = undefined;
        }
        if (res === null) {
          await deleteStored();
          throw authRequiredError(ctx.alias, 'the sign-in has expired or was revoked');
        }
      }
      ctx.logger?.debug('oauth token obtained', {
        instance: ctx.alias,
        grant: 'refresh_token',
        reason,
      });
      return res;
    },
  });
  return {
    mode: 'oauth_user',
    identity: 'per-user',
    getAuthHeader: () => cache.getAuthHeader(),
    onUnauthorized: (rejected) => cache.onUnauthorized(rejected),
  };
}
