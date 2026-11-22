import { createServer, request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthContext } from '../../../src/auth/oauth-common.js';
import { createTokenEndpoint } from '../../../src/auth/oauth-token.js';
import {
  CALLBACK_PATH,
  LoginError,
  authorizeUrl,
  codeChallenge,
  createOAuthUserAuth,
  createPkcePair,
  createState,
  exchangeCode,
  isBrowserSafeUrl,
  listenForCallback,
  loginWithBrowser,
  logout,
  parseStoredUserToken,
  redirectUriFor,
  serializeStoredUserToken,
  type CallbackListener,
} from '../../../src/auth/oauth-user-pkce.js';
import { createLogger, type LogSink } from '../../../src/logging/logger.js';
import { clearKnownSecrets, redactString } from '../../../src/logging/redact.js';
import { SnError } from '../../../src/sn/errors.js';
import { memoryStore, type MemoryStore } from '../../helpers/memory-store.js';
import { JSON_HEADERS, MOCK_ORIGIN, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

// Synthetic values only.
const CLIENT_ID = 'synthetic-pkce-client';
const CLIENT_SECRET = 'synthetic-pkce-secret-W4';
const ACCOUNT = 'dev:refresh';
const TOKEN_PATH = '/oauth_token.do';
const BINDING = { origin: MOCK_ORIGIN, clientId: CLIENT_ID };

let sn: MockSn;
let lines: string[];
let open: CallbackListener[];

beforeEach(() => {
  sn = createMockSn();
  lines = [];
  open = [];
});

afterEach(async () => {
  await Promise.all(open.map((l) => l.close()));
  clearKnownSecrets();
  await sn.close();
});

function ctx(store?: MemoryStore): AuthContext {
  const sink: LogSink = { write: (line) => lines.push(line) };
  return {
    alias: 'dev',
    origin: MOCK_ORIGIN,
    environment: 'development',
    timeouts: { readMs: 1000, writeMs: 1000 },
    dispatcher: sn.agent,
    sleep: () => Promise.resolve(),
    random: () => 0.5,
    logger: createLogger({ level: 'debug', stream: sink }),
    ...(store === undefined ? {} : { store }),
  };
}

interface HttpResult {
  status: number;
  body: string;
  headers: IncomingHttpHeaders;
}

/** A plain node:http request (the global MockAgent only covers undici). */
function hit(url: string, opts: { method?: string; host?: string } = {}): Promise<HttpResult> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? 'GET',
        agent: false,
        ...(opts.host === undefined ? {} : { headers: { host: opts.host } }),
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function listener(
  state = 'a'.repeat(32),
  extra: { timeoutMs?: number; signal?: AbortSignal } = {},
) {
  const l = await listenForCallback({ port: 0, state, ...extra });
  open.push(l);
  return l;
}

function callback(l: CallbackListener, params: Record<string, string>): string {
  return `${l.redirectUri}?${new URLSearchParams(params).toString()}`;
}

async function loginFailure(p: Promise<unknown>): Promise<LoginError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(LoginError);
    return err as LoginError;
  }
  throw new Error('expected a LoginError');
}

async function snFailure(p: Promise<unknown>): Promise<SnError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SnError);
    return err as SnError;
  }
  throw new Error('expected an SnError');
}

interface TokenCall {
  form: URLSearchParams;
}

function tokenReplies(...replies: Array<{ status: number; body: unknown }>): TokenCall[] {
  const calls: TokenCall[] = [];
  for (const r of replies) {
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply((opts) => {
      calls.push({ form: new URLSearchParams(String(opts.body)) });
      return { statusCode: r.status, data: JSON.stringify(r.body), responseOptions: JSON_HEADERS };
    });
  }
  return calls;
}

const ok = (n: number, refresh?: string) => ({
  status: 200,
  body: {
    access_token: `synthetic-access-${n}`,
    ...(refresh === undefined ? {} : { refresh_token: refresh }),
    token_type: 'Bearer',
    expires_in: 1800,
  },
});
const rejected = { status: 401, body: { error: 'invalid_grant' } };

describe('PKCE, state and the authorize URL', () => {
  it('matches the RFC 7636 Appendix B example', () => {
    const bytes = Buffer.from([
      116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37, 77,
      105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
    ]);
    const pair = createPkcePair(() => bytes);
    expect(pair.verifier).toBe('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk');
    expect(pair.challenge).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
    expect(codeChallenge(pair.verifier)).toBe(pair.challenge);
  });

  it('makes a fresh 43-character verifier and a 32-hex state each time', () => {
    const a = createPkcePair();
    const b = createPkcePair();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.verifier).not.toBe(b.verifier);
    expect(createState()).toMatch(/^[0-9a-f]{32}$/);
    expect(createState()).not.toBe(createState());
  });

  it('builds the oauth_auth.do URL with S256 and the loopback redirect', () => {
    const url = new URL(
      authorizeUrl(MOCK_ORIGIN, {
        clientId: CLIENT_ID,
        redirectUri: redirectUriFor(8766),
        state: 'f'.repeat(32),
        challenge: 'c'.repeat(43),
      }),
    );
    expect(url.origin).toBe(MOCK_ORIGIN);
    expect(url.pathname).toBe('/oauth_auth.do');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      response_type: 'code',
      client_id: CLIENT_ID,
      redirect_uri: 'http://127.0.0.1:8766/callback',
      state: 'f'.repeat(32),
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
    });
    expect(isBrowserSafeUrl(url.href)).toBe(true);
  });

  it.each([
    'http://example1.service-now.com/oauth_auth.do',
    "https://example1.service-now.com/oauth_auth.do?x='a'",
    'https://example1.service-now.com/oauth_auth.do?x=a b',
    'https://example1.service-now.com/oauth_auth.do?x=$(calc)',
    'https://example1.service-now.com/oauth_auth.do?x=`calc`',
    'https://example1.service-now.com/oauth_auth.do?x="a"',
    'https://user@example1.service-now.com/',
  ])('refuses to hand %s to the browser launcher', (url) => {
    expect(isBrowserSafeUrl(url)).toBe(false);
  });
});

describe('listenForCallback', () => {
  it('returns the code for a matching state and shows a fixed page', async () => {
    const l = await listener();
    expect(l.redirectUri).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const res = await hit(callback(l, { code: 'synthetic-code-1', state: 'a'.repeat(32) }));
    expect(res.status).toBe(200);
    expect(res.body).toContain('You can close this tab');
    expect(res.body).not.toContain('synthetic-code-1');
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.headers['content-security-policy']).toBe("default-src 'none'");
    await expect(l.code).resolves.toBe('synthetic-code-1');
  });

  it('closes after the first callback', async () => {
    const l = await listener();
    await hit(callback(l, { code: 'synthetic-code-1', state: 'a'.repeat(32) }));
    await l.code;
    await l.close();
    await expect(hit(l.redirectUri)).rejects.toThrow();
  });

  it('stops the login on a wrong or missing state', async () => {
    const l = await listener();
    const res = await hit(callback(l, { code: 'synthetic-code-1', state: 'b'.repeat(32) }));
    expect(res.status).toBe(400);
    expect((await loginFailure(l.code)).code).toBe('LOGIN_STATE_MISMATCH');

    const m = await listener();
    await hit(callback(m, { code: 'synthetic-code-1' }));
    expect((await loginFailure(m.code)).code).toBe('LOGIN_STATE_MISMATCH');
  });

  it('treats a repeated state or code parameter as malformed', async () => {
    const l = await listener();
    await hit(`${l.redirectUri}?state=${'a'.repeat(32)}&state=${'a'.repeat(32)}&code=x`);
    expect((await loginFailure(l.code)).code).toBe('LOGIN_STATE_MISMATCH');

    const m = await listener();
    await hit(`${m.redirectUri}?state=${'a'.repeat(32)}&code=x&code=y`);
    expect((await loginFailure(m.code)).code).toBe('LOGIN_BAD_CALLBACK');
  });

  it('reports an OAuth error without echoing untrusted text', async () => {
    const l = await listener();
    const res = await hit(
      callback(l, { error: 'access_denied', error_description: '<b>x</b>', state: 'a'.repeat(32) }),
    );
    expect(res.body).not.toContain('<b>x</b>');
    const err = await loginFailure(l.code);
    expect(err.code).toBe('LOGIN_DENIED');
    expect(err.message).toContain('access_denied');

    const m = await listener();
    await hit(callback(m, { error: '<script>', state: 'a'.repeat(32) }));
    expect((await loginFailure(m.code)).message).toContain('unrecognised_error');
  });

  it('rejects a callback without a usable code', async () => {
    const l = await listener();
    await hit(callback(l, { state: 'a'.repeat(32) }));
    expect((await loginFailure(l.code)).code).toBe('LOGIN_BAD_CALLBACK');
  });

  it('ignores other paths, other methods and a foreign Host header', async () => {
    const l = await listener();
    const base = l.redirectUri.slice(0, -CALLBACK_PATH.length);
    expect((await hit(`${base}/favicon.ico`)).status).toBe(404);
    expect((await hit(l.redirectUri, { method: 'POST' })).status).toBe(405);
    expect(
      (await hit(callback(l, { code: 'x', state: 'a'.repeat(32) }), { host: 'evil.example:80' }))
        .status,
    ).toBe(400);
    // Still waiting: a real callback afterwards succeeds.
    await hit(callback(l, { code: 'synthetic-code-2', state: 'a'.repeat(32) }));
    await expect(l.code).resolves.toBe('synthetic-code-2');
  });

  it('times out', async () => {
    const l = await listener('a'.repeat(32), { timeoutMs: 20 });
    expect((await loginFailure(l.code)).code).toBe('LOGIN_TIMEOUT');
  });

  it('is cancelled by the abort signal, also when already aborted', async () => {
    const ac = new AbortController();
    const l = await listener('a'.repeat(32), { signal: ac.signal });
    ac.abort();
    expect((await loginFailure(l.code)).code).toBe('LOGIN_ABORTED');

    const m = await listener('a'.repeat(32), { signal: AbortSignal.abort() });
    expect((await loginFailure(m.code)).code).toBe('LOGIN_ABORTED');
  });

  it('close() cancels a pending wait', async () => {
    const l = await listener();
    await l.close();
    expect((await loginFailure(l.code)).code).toBe('LOGIN_ABORTED');
  });

  it('reports a busy port clearly', async () => {
    const blocker = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const port = (blocker.address() as AddressInfo).port;
    try {
      const err = await loginFailure(listenForCallback({ port, state: 'a'.repeat(32) }));
      expect(err.code).toBe('LOGIN_PORT_IN_USE');
      expect(err.hint).toContain('redirectPort');
    } finally {
      await new Promise<void>((r) => blocker.close(() => r()));
    }
  });
});

describe('exchangeCode', () => {
  const endpoint = () =>
    createTokenEndpoint({
      alias: 'dev',
      origin: MOCK_ORIGIN,
      environment: 'development',
      mode: 'oauth_user',
      timeouts: { readMs: 1000, writeMs: 1000 },
      dispatcher: sn.agent,
      sleep: () => Promise.resolve(),
    });
  const base = {
    clientId: CLIENT_ID,
    code: 'synthetic-code-1',
    verifier: 'v'.repeat(43),
    redirectUri: redirectUriFor(8766),
  };

  it('sends the code, verifier and redirect URI, and no secret for a public client', async () => {
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'));
    const res = await exchangeCode(endpoint(), base);
    expect(res).toEqual({
      accessToken: 'synthetic-access-1',
      refreshToken: 'synthetic-refresh-1',
      expiresInSec: 1800,
    });
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'authorization_code',
      code: 'synthetic-code-1',
      redirect_uri: 'http://127.0.0.1:8766/callback',
      client_id: CLIENT_ID,
      code_verifier: 'v'.repeat(43),
    });
  });

  it('sends the client secret for a confidential client', async () => {
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'));
    await exchangeCode(endpoint(), { ...base, clientSecret: CLIENT_SECRET });
    expect(calls[0]?.form.get('client_secret')).toBe(CLIENT_SECRET);
  });

  it('explains a rejected exchange for public and confidential clients', async () => {
    tokenReplies(rejected, rejected);
    const pub = await snFailure(exchangeCode(endpoint(), base));
    expect(pub.code).toBe('AUTH_FAILED');
    expect(pub.hint).toContain('Public Client');
    const conf = await snFailure(
      exchangeCode(endpoint(), { ...base, clientSecret: CLIENT_SECRET }),
    );
    expect(conf.hint).toContain('auth.clientSecret');
  });

  it('requires a refresh token', async () => {
    tokenReplies(ok(1));
    expect((await loginFailure(exchangeCode(endpoint(), base))).code).toBe(
      'LOGIN_NO_REFRESH_TOKEN',
    );
  });

  it('passes other failures through', async () => {
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply(500, '').times(3);
    expect((await snFailure(exchangeCode(endpoint(), base))).code).toBe('SN_SERVER_ERROR');
  });
});

describe('stored sign-in records', () => {
  it('round-trips and is bound to the origin and client', () => {
    const raw = serializeStoredUserToken(BINDING, 'synthetic-refresh-1');
    expect(parseStoredUserToken(raw, BINDING)).toBe('synthetic-refresh-1');
    expect(parseStoredUserToken(raw, { ...BINDING, clientId: 'other' })).toBeNull();
    expect(parseStoredUserToken(raw, { ...BINDING, origin: 'https://x.service-now.com' })).toBe(
      null,
    );
  });

  it.each([
    'not json',
    'null',
    '7',
    JSON.stringify({ v: 2, mode: 'oauth_user', ...BINDING, refreshToken: 'r' }),
    JSON.stringify({ v: 1, ...BINDING, username: 'u', refreshToken: 'r' }), // an oauth_password record
    JSON.stringify({ v: 1, mode: 'oauth_user', ...BINDING, refreshToken: '' }),
    JSON.stringify({ v: 1, mode: 'oauth_user', ...BINDING }),
  ])('rejects %s', (raw) => {
    expect(parseStoredUserToken(raw, BINDING)).toBeNull();
  });
});

describe('loginWithBrowser', () => {
  /** A fake browser: follows the authorize URL straight to the redirect with a code. */
  function browser(code = 'synthetic-code-1', override: Record<string, string> = {}) {
    const urls: string[] = [];
    return {
      urls,
      open: async (url: string) => {
        urls.push(url);
        const u = new URL(url);
        const redirect = u.searchParams.get('redirect_uri') ?? '';
        const state = u.searchParams.get('state') ?? '';
        await hit(`${redirect}?${new URLSearchParams({ code, state, ...override }).toString()}`);
      },
    };
  }

  it('signs in end to end and stores the refresh token', async () => {
    const store = memoryStore();
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'));
    const b = browser();
    const shown: Array<[string, string]> = [];
    const res = await loginWithBrowser({
      creds: { clientId: CLIENT_ID, redirectPort: 0 },
      ctx: { ...ctx(store), store },
      openBrowser: b.open,
      showUrl: (url, how) => shown.push([url, how]),
    });
    expect(res).toEqual({ accessToken: 'synthetic-access-1', expiresInSec: 1800, store: 'file' });
    expect(shown).toEqual([[b.urls[0], 'auto']]);
    const authorize = new URL(b.urls[0] ?? '');
    const form = calls[0]?.form;
    expect(form?.get('redirect_uri')).toBe(authorize.searchParams.get('redirect_uri'));
    expect(codeChallenge(form?.get('code_verifier') ?? '')).toBe(
      authorize.searchParams.get('code_challenge'),
    );
    expect(parseStoredUserToken(store.data.get(ACCOUNT) ?? '', BINDING)).toBe(
      'synthetic-refresh-1',
    );
    // The code, the verifier and the stored token never show up unredacted in logs.
    expect(lines.join('\n')).not.toContain('synthetic-refresh-1');
  });

  it('only shows the URL with --no-browser, and still completes', async () => {
    const store = memoryStore();
    tokenReplies(ok(1, 'synthetic-refresh-1'));
    const b = browser();
    const res = await loginWithBrowser({
      creds: { clientId: CLIENT_ID, redirectPort: 0 },
      ctx: { ...ctx(store), store },
      showUrl: (url, how) => {
        expect(how).toBe('manual');
        void b.open(url); // the user opens it by hand
      },
    });
    expect(res.accessToken).toBe('synthetic-access-1');
  });

  it('keeps waiting when the browser cannot be opened', async () => {
    const store = memoryStore();
    tokenReplies(ok(1, 'synthetic-refresh-1'));
    const b = browser();
    let shownUrl = '';
    const login = loginWithBrowser({
      creds: { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, redirectPort: 0 },
      ctx: { ...ctx(store), store },
      openBrowser: () => Promise.reject(new Error('no display')),
      showUrl: (url) => {
        shownUrl = url;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    await b.open(shownUrl);
    expect((await login).accessToken).toBe('synthetic-access-1');
    expect(lines.join('\n')).toContain('could not open a browser');
  });

  it('fails when the store cannot keep the token', async () => {
    const store = memoryStore();
    store.failing.set = true;
    tokenReplies(ok(1, 'synthetic-refresh-1'));
    const b = browser();
    const err = await loginFailure(
      loginWithBrowser({
        creds: { clientId: CLIENT_ID, redirectPort: 0 },
        ctx: { ...ctx(store), store },
        openBrowser: b.open,
        showUrl: () => undefined,
      }),
    );
    expect(err.code).toBe('LOGIN_STORE_FAILED');
  });

  it('does not exchange anything after a denied consent', async () => {
    const store = memoryStore();
    const b = browser('x', { error: 'access_denied' });
    const err = await loginFailure(
      loginWithBrowser({
        creds: { clientId: CLIENT_ID, redirectPort: 0 },
        ctx: { ...ctx(store), store },
        openBrowser: b.open,
        showUrl: () => undefined,
      }),
    );
    expect(err.code).toBe('LOGIN_DENIED');
    expect(store.data.size).toBe(0);
  });

  it('rejects empty client settings', async () => {
    const store = memoryStore();
    const base = { ctx: { ...ctx(store), store }, showUrl: () => undefined };
    await expect(
      loginWithBrowser({ ...base, creds: { clientId: '', redirectPort: 0 } }),
    ).rejects.toThrow(/clientId/);
    await expect(
      loginWithBrowser({
        ...base,
        creds: { clientId: CLIENT_ID, clientSecret: '', redirectPort: 0 },
      }),
    ).rejects.toThrow(/clientSecret/);
  });
});

describe('createOAuthUserAuth', () => {
  const auth = (store?: MemoryStore, clientSecret?: string) =>
    createOAuthUserAuth(
      {
        clientId: CLIENT_ID,
        redirectPort: 8766,
        ...(clientSecret === undefined ? {} : { clientSecret }),
      },
      ctx(store),
    );
  const stored = (token: string) => serializeStoredUserToken(BINDING, token);

  it('is a per-user provider', () => {
    const p = auth(memoryStore());
    expect(p.mode).toBe('oauth_user');
    expect(p.identity).toBe('per-user');
  });

  it('asks for `switchboard login` when nobody is signed in, without any request', async () => {
    const err = await snFailure(auth(memoryStore()).getAuthHeader());
    expect(err.code).toBe('AUTH_REQUIRED');
    expect(err.hint).toContain('switchboard login dev');
    expect((await snFailure(auth().getAuthHeader())).code).toBe('AUTH_REQUIRED');
  });

  it('uses the stored refresh token', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    const calls = tokenReplies(ok(1));
    expect(await auth(store).getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'refresh_token',
      client_id: CLIENT_ID,
      refresh_token: 'synthetic-refresh-1',
    });
  });

  it('sends the client secret when configured', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    const calls = tokenReplies(ok(1));
    await auth(store, CLIENT_SECRET).getAuthHeader();
    expect(calls[0]?.form.get('client_secret')).toBe(CLIENT_SECRET);
    expect(redactString(`x ${CLIENT_SECRET}`)).not.toContain(CLIENT_SECRET);
  });

  it('saves a rotated refresh token', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    tokenReplies(ok(1, 'synthetic-refresh-2'));
    await auth(store).getAuthHeader();
    expect(parseStoredUserToken(store.data.get(ACCOUNT) ?? '', BINDING)).toBe(
      'synthetic-refresh-2',
    );
  });

  it('keeps working in memory when saving a rotated token fails', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    store.failing.set = true;
    tokenReplies(ok(1, 'synthetic-refresh-2'));
    expect(await auth(store).getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(lines.join('\n')).toContain('kept in memory only');
  });

  it('deletes a rejected token and asks for a new login', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    const calls = tokenReplies(rejected);
    const err = await snFailure(auth(store).getAuthHeader());
    expect(err.code).toBe('AUTH_REQUIRED');
    expect(err.message).toContain('expired or was revoked');
    expect(store.data.has(ACCOUNT)).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('picks up a newer login that replaced the stored token', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    const p = auth(store);
    tokenReplies(ok(1));
    await p.getAuthHeader();
    // The user ran `switchboard login` again meanwhile; the old token is now revoked.
    store.data.set(ACCOUNT, stored('synthetic-refresh-2'));
    const calls = tokenReplies(rejected, ok(2));
    expect(await p.onUnauthorized('Bearer synthetic-access-1')).toBe(true);
    expect(await p.getAuthHeader()).toBe('Bearer synthetic-access-2');
    expect(calls.map((c) => c.form.get('refresh_token'))).toEqual([
      'synthetic-refresh-1',
      'synthetic-refresh-2',
    ]);
  });

  it('asks for a login when the newer token is rejected too', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    const p = auth(store);
    tokenReplies(ok(1));
    await p.getAuthHeader();
    store.data.set(ACCOUNT, stored('synthetic-refresh-2'));
    tokenReplies(rejected, rejected);
    expect((await snFailure(p.onUnauthorized('Bearer synthetic-access-1'))).code).toBe(
      'AUTH_REQUIRED',
    );
    expect(store.data.has(ACCOUNT)).toBe(false);
  });

  it('picks up a login made after an AUTH_REQUIRED error, without a restart', async () => {
    const store = memoryStore();
    const p = auth(store);
    expect((await snFailure(p.getAuthHeader())).code).toBe('AUTH_REQUIRED');
    store.data.set(ACCOUNT, stored('synthetic-refresh-1'));
    tokenReplies(ok(1));
    expect(await p.getAuthHeader()).toBe('Bearer synthetic-access-1');
  });

  it('deletes a record that belongs to another configuration', async () => {
    const store = memoryStore({
      [ACCOUNT]: serializeStoredUserToken({ ...BINDING, clientId: 'other' }, 'synthetic-refresh-1'),
    });
    expect((await snFailure(auth(store).getAuthHeader())).code).toBe('AUTH_REQUIRED');
    expect(store.data.has(ACCOUNT)).toBe(false);
    expect(lines.join('\n')).toContain('does not match the configuration');
  });

  it('treats an unreadable store as signed out and warns', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    store.failing.get = true;
    expect((await snFailure(auth(store).getAuthHeader())).code).toBe('AUTH_REQUIRED');
    expect(lines.join('\n')).toContain('could not read the stored per-user sign-in');
  });

  it('warns when a rejected token cannot be deleted', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    store.failing.delete = true;
    tokenReplies(rejected);
    expect((await snFailure(auth(store).getAuthHeader())).code).toBe('AUTH_REQUIRED');
    expect(lines.join('\n')).toContain('could not delete');
  });

  it('keeps the token on a network or server failure', async () => {
    const store = memoryStore({ [ACCOUNT]: stored('synthetic-refresh-1') });
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply(503, '').times(3);
    expect((await snFailure(auth(store).getAuthHeader())).code).toBe('SN_SERVER_ERROR');
    expect(store.data.has(ACCOUNT)).toBe(true);
  });

  it('rejects empty client settings', () => {
    expect(() => createOAuthUserAuth({ clientId: '', redirectPort: 8766 }, ctx())).toThrow(
      /clientId/,
    );
    expect(() =>
      createOAuthUserAuth({ clientId: CLIENT_ID, clientSecret: '', redirectPort: 8766 }, ctx()),
    ).toThrow(/clientSecret/);
  });
});

describe('logout', () => {
  const REVOKE = '/oauth_revoke_token.do';

  it('revokes the stored token on its origin, then deletes it', async () => {
    const store = memoryStore({
      [ACCOUNT]: serializeStoredUserToken(BINDING, 'synthetic-refresh-1'),
    });
    let seen = '';
    sn.pool.intercept({ path: (p) => p.startsWith(REVOKE), method: 'GET' }).reply((opts) => {
      seen = String(opts.path);
      return { statusCode: 200, data: '' };
    });
    expect(await logout({ ...ctx(store), store }, { revoke: true })).toEqual({
      removed: true,
      revoked: 'yes',
    });
    expect(seen).toBe(`${REVOKE}?token=synthetic-refresh-1`);
    expect(store.data.has(ACCOUNT)).toBe(false);
  });

  it('also removes an oauth_password refresh token', async () => {
    const store = memoryStore({
      [ACCOUNT]: JSON.stringify({ v: 1, ...BINDING, username: 'u', refreshToken: 'synthetic-r' }),
    });
    sn.pool.intercept({ path: `${REVOKE}?token=synthetic-r`, method: 'GET' }).reply(200, '');
    expect((await logout({ ...ctx(store), store }, { revoke: true })).revoked).toBe('yes');
  });

  it('does nothing when no sign-in is stored', async () => {
    const store = memoryStore();
    expect(await logout({ ...ctx(store), store }, { revoke: true })).toEqual({
      removed: false,
      revoked: 'skipped',
    });
  });

  it('never sends a token to another origin, and honours --no-revoke', async () => {
    const other = memoryStore({
      [ACCOUNT]: serializeStoredUserToken(
        { ...BINDING, origin: 'https://other.service-now.com' },
        'synthetic-refresh-1',
      ),
    });
    expect((await logout({ ...ctx(other), store: other }, { revoke: true })).revoked).toBe(
      'skipped',
    );
    expect(other.data.size).toBe(0);

    const local = memoryStore({ [ACCOUNT]: serializeStoredUserToken(BINDING, 'synthetic-r') });
    expect(await logout({ ...ctx(local), store: local }, { revoke: false })).toEqual({
      removed: true,
      revoked: 'skipped',
    });
  });

  it('still deletes the local copy when revocation fails', async () => {
    const store = memoryStore({
      [ACCOUNT]: serializeStoredUserToken(BINDING, 'synthetic-refresh-1'),
    });
    sn.pool
      .intercept({ path: (p) => p.startsWith(REVOKE), method: 'GET' })
      .reply(500, '')
      .times(3);
    expect((await logout({ ...ctx(store), store }, { revoke: true })).revoked).toBe('failed');
    expect(store.data.has(ACCOUNT)).toBe(false);
    const log = lines.join('\n');
    expect(log).toContain('could not revoke');
    expect(log).not.toContain('synthetic-refresh-1');
  });
});
