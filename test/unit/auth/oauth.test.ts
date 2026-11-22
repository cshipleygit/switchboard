import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AuthContext } from '../../../src/auth/oauth-common.js';
import { createOAuthClientCredentialsAuth } from '../../../src/auth/oauth-client-credentials.js';
import { createOAuthPasswordAuth, parseStoredRefresh } from '../../../src/auth/oauth-password.js';
import {
  createTokenEndpoint,
  isRejection,
  parseTokenResponse,
} from '../../../src/auth/oauth-token.js';
import { createLogger, type LogSink } from '../../../src/logging/logger.js';
import { REDACTED, clearKnownSecrets, redactString } from '../../../src/logging/redact.js';
import { SnClient } from '../../../src/sn/client.js';
import { SnError } from '../../../src/sn/errors.js';
import { tableUrl } from '../../../src/sn/urls.js';
import { memoryStore } from '../../helpers/memory-store.js';
import { JSON_HEADERS, MOCK_ORIGIN, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

// Synthetic values only.
const CLIENT_ID = 'synthetic-client-id';
const CLIENT_SECRET = 'synthetic-client-secret-Q7';
const USER = 'synthetic.integration';
const PASS = 'synthetic-pass-Zr81';
const TOKEN_PATH = '/oauth_token.do';
const LIST = '/api/now/table/incident';
const ACCOUNT = 'dev:refresh';

let sn: MockSn;
let clock: number;
let lines: string[];

beforeEach(() => {
  sn = createMockSn();
  clock = 5_000_000;
  lines = [];
});

afterEach(async () => {
  clearKnownSecrets();
  await sn.close();
});

function ctx(extra: Partial<AuthContext> = {}): AuthContext {
  const sink: LogSink = { write: (line) => lines.push(line) };
  return {
    alias: 'dev',
    origin: MOCK_ORIGIN,
    environment: 'development',
    timeouts: { readMs: 1000, writeMs: 1000 },
    dispatcher: sn.agent,
    sleep: () => Promise.resolve(),
    random: () => 0.5,
    now: () => clock,
    logger: createLogger({ level: 'debug', stream: sink }),
    ...extra,
  };
}

interface TokenCall {
  form: URLSearchParams;
  headers: Record<string, string>;
}

/** Queues token endpoint replies and records each request's form body. */
function tokenReplies(...replies: Array<{ status: number; body: unknown }>): TokenCall[] {
  const calls: TokenCall[] = [];
  for (const r of replies) {
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply((opts) => {
      calls.push({
        form: new URLSearchParams(String(opts.body)),
        headers: Object.fromEntries(
          Object.entries(opts.headers as Record<string, string>).map(([k, v]) => [
            k.toLowerCase(),
            v,
          ]),
        ),
      });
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
    scope: 'useraccount',
    token_type: 'Bearer',
    expires_in: 1800,
  },
});
const rejected = { status: 401, body: { error: 'access_denied' } };

function passwordAuth(extra: Partial<AuthContext> = {}) {
  return createOAuthPasswordAuth(
    { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, username: USER, password: PASS },
    ctx(extra),
  );
}

function storedRecord(token: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    v: 1,
    origin: MOCK_ORIGIN,
    clientId: CLIENT_ID,
    username: USER,
    refreshToken: token,
    ...over,
  });
}

async function failure(p: Promise<unknown>): Promise<SnError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SnError);
    return err as SnError;
  }
  throw new Error('expected an SnError');
}

describe('parseTokenResponse', () => {
  it('accepts the documented shape and a digit-string expires_in', () => {
    expect(parseTokenResponse({ access_token: 'a1b2c3d4', expires_in: '1800' }, 'dev')).toEqual({
      accessToken: 'a1b2c3d4',
      expiresInSec: 1800,
    });
  });

  it.each([
    ['no body', null],
    ['no access token', { expires_in: 1800 }],
    ['no expires_in', { access_token: 'a1b2c3d4' }],
    ['zero lifetime', { access_token: 'a1b2c3d4', expires_in: 0 }],
    ['fractional lifetime', { access_token: 'a1b2c3d4', expires_in: 1.5 }],
    ['absurd lifetime', { access_token: 'a1b2c3d4', expires_in: 10 ** 9 }],
    ['another token type', { access_token: 'a1b2c3d4', expires_in: 60, token_type: 'mac' }],
    ['header-unsafe token', { access_token: 'a1b2\r\nX: y', expires_in: 60 }],
  ])('rejects %s', (_n, body) => {
    expect(() => parseTokenResponse(body, 'dev')).toThrow(/unexpected OAuth token response/);
  });
});

describe('token endpoint', () => {
  it('posts a form body without an Authorization header and registers tokens as secrets', async () => {
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'));
    const endpoint = createTokenEndpoint({
      alias: 'dev',
      origin: MOCK_ORIGIN,
      environment: 'development',
      mode: 'oauth_client_credentials',
      timeouts: { readMs: 1000, writeMs: 1000 },
      dispatcher: sn.agent,
    });
    const res = await endpoint.request({ grant_type: 'client_credentials', client_id: 'x' });
    expect(res.refreshToken).toBe('synthetic-refresh-1');
    expect(calls[0]?.headers['content-type']).toBe('application/x-www-form-urlencoded');
    expect(Object.keys(calls[0]?.headers ?? {})).not.toContain('authorization');
    expect(redactString('x synthetic-access-1 synthetic-refresh-1')).toBe(
      `x ${REDACTED} ${REDACTED}`,
    );
  });

  it('maps 400 and 401 to a rejection; other errors pass through', async () => {
    tokenReplies({ status: 400, body: {} }, rejected, { status: 403, body: {} });
    const endpoint = createTokenEndpoint({
      alias: 'dev',
      origin: MOCK_ORIGIN,
      environment: 'development',
      mode: 'oauth_password',
      timeouts: { readMs: 1000, writeMs: 1000 },
      dispatcher: sn.agent,
    });
    for (const status of [400, 401]) {
      const e = await failure(endpoint.request({ grant_type: 'password' }));
      expect(e.code).toBe('AUTH_FAILED');
      expect(e.httpStatus).toBe(status);
      expect(isRejection(e)).toBe(true);
    }
    const e = await failure(endpoint.request({ grant_type: 'password' }));
    expect(e.code).toBe('SN_FORBIDDEN');
    expect(isRejection(e)).toBe(false);
    expect(isRejection(new Error('x'))).toBe(false);
  });
});

describe('oauth_password', () => {
  it('uses the password grant first and stores the refresh token bound to the config', async () => {
    const store = memoryStore();
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'));
    const auth = passwordAuth({ store });
    expect(auth.mode).toBe('oauth_password');
    expect(auth.identity).toBe('shared');
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'password',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
      username: USER,
      password: PASS,
    });
    expect(
      parseStoredRefresh(store.data.get(ACCOUNT) ?? '', {
        origin: MOCK_ORIGIN,
        clientId: CLIENT_ID,
        username: USER,
      }),
    ).toBe('synthetic-refresh-1');
    // Cached: no second request.
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(calls).toHaveLength(1);
  });

  it('starts from a stored refresh token and never sends the password', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-0') });
    const calls = tokenReplies(ok(1));
    const auth = passwordAuth({ store });
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(calls[0]?.form.get('grant_type')).toBe('refresh_token');
    expect(calls[0]?.form.get('refresh_token')).toBe('synthetic-refresh-0');
    expect(calls[0]?.form.has('password')).toBe(false);
    // The refresh grant returned no new refresh token, so the stored one stays.
    expect(store.data.get(ACCOUNT)).toBe(storedRecord('synthetic-refresh-0'));
  });

  it('saves a rotated refresh token', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-0') });
    tokenReplies(ok(1, 'synthetic-refresh-9'));
    await passwordAuth({ store }).getAuthHeader();
    expect(store.data.get(ACCOUNT)).toBe(storedRecord('synthetic-refresh-9'));
  });

  it('refreshes with the refresh token near expiry', async () => {
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'), ok(2));
    const auth = passwordAuth();
    await auth.getAuthHeader();
    clock += 1800_000 - 60_000;
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-2');
    expect(calls.map((c) => c.form.get('grant_type'))).toEqual(['password', 'refresh_token']);
  });

  it('falls back to the password grant when the refresh token is rejected, and deletes it', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-old') });
    const calls = tokenReplies(rejected, ok(1, 'synthetic-refresh-new'));
    const auth = passwordAuth({ store });
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(calls.map((c) => c.form.get('grant_type'))).toEqual(['refresh_token', 'password']);
    expect(store.data.get(ACCOUNT)).toBe(storedRecord('synthetic-refresh-new'));
  });

  it('does not try the password after a network failure of the refresh grant', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-0') });
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply(503, '').times(3);
    const e = await failure(passwordAuth({ store }).getAuthHeader());
    expect(e.code).toBe('SN_SERVER_ERROR');
    expect(store.data.has(ACCOUNT)).toBe(true);
  });

  it('latches after a rejected password: later calls fail without contacting ServiceNow', async () => {
    const calls = tokenReplies(rejected);
    const auth = passwordAuth();
    const first = await failure(auth.getAuthHeader());
    expect(first.code).toBe('AUTH_FAILED');
    expect(first.hint).toMatch(/does not retry/);
    const second = await failure(auth.getAuthHeader());
    expect(second.code).toBe('AUTH_FAILED');
    expect(second.message).toMatch(/will not try again/);
    await expect(auth.onUnauthorized('Bearer x')).rejects.toBeInstanceOf(SnError);
    expect(calls).toHaveLength(1);
  });

  it('ignores and deletes a stored token that belongs to another configuration', async () => {
    for (const over of [
      { origin: 'https://other.service-now.com' },
      { clientId: 'other-client' },
      { username: 'other.user' },
      { v: 2 },
      { refreshToken: '' },
    ]) {
      const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-x', over) });
      const calls = tokenReplies(ok(1));
      await passwordAuth({ store }).getAuthHeader();
      expect(calls[0]?.form.get('grant_type')).toBe('password');
      expect(store.data.has(ACCOUNT)).toBe(false);
    }
    expect(parseStoredRefresh('not json', { origin: '', clientId: '', username: '' })).toBeNull();
    expect(parseStoredRefresh('null', { origin: '', clientId: '', username: '' })).toBeNull();
  });

  it('keeps working in memory when the store fails, and logs a warning without secrets', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-0') });
    store.failing = { get: true, set: true, delete: true };
    const calls = tokenReplies(
      ok(1, 'synthetic-refresh-1'),
      rejected,
      ok(2, 'synthetic-refresh-2'),
    );
    const auth = passwordAuth({ store });
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    clock += 1800_000;
    // The in-memory refresh token is rejected; deleting it from the store fails too.
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-2');
    expect(calls.map((c) => c.form.get('grant_type'))).toEqual([
      'password',
      'refresh_token',
      'password',
    ]);
    const warnings = lines.filter((l) => l.includes('"level":"warn"'));
    expect(warnings.length).toBe(4);
    for (const line of lines) {
      for (const secret of [PASS, CLIENT_SECRET, 'synthetic-access-1', 'synthetic-refresh-1']) {
        expect(line).not.toContain(secret);
      }
    }
  });

  it('reports a failing stored-token delete during the mismatch cleanup as a warning', async () => {
    const store = memoryStore({ [ACCOUNT]: storedRecord('synthetic-refresh-x', { v: 2 }) });
    store.failing = { delete: true };
    tokenReplies(ok(1));
    expect(await passwordAuth({ store }).getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(lines.some((l) => l.includes('could not read the stored refresh token'))).toBe(true);
  });

  it('works without a store and without a logger', async () => {
    tokenReplies(ok(1, 'synthetic-refresh-1'), rejected, ok(2));
    const auth = createOAuthPasswordAuth(
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET, username: USER, password: PASS },
      { ...ctx(), logger: undefined } as unknown as AuthContext,
    );
    await auth.getAuthHeader();
    clock += 1800_000;
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-2');
  });

  it('a 401 on an API call triggers one refresh and the call is retried', async () => {
    const calls = tokenReplies(ok(1, 'synthetic-refresh-1'), ok(2));
    const auth = passwordAuth();
    const seen: string[] = [];
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply((opts) => {
      seen.push((opts.headers as Record<string, string>)['Authorization'] ?? '');
      return { statusCode: 401, data: '{}', responseOptions: JSON_HEADERS };
    });
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply((opts) => {
      seen.push((opts.headers as Record<string, string>)['Authorization'] ?? '');
      return { statusCode: 200, data: '{"result":[]}', responseOptions: JSON_HEADERS };
    });
    const client = new SnClient({
      alias: 'dev',
      origin: MOCK_ORIGIN,
      environment: 'development',
      auth,
      timeouts: { readMs: 1000, writeMs: 1000 },
      dispatcher: sn.agent,
      sleep: () => Promise.resolve(),
    });
    expect((await client.get(tableUrl(MOCK_ORIGIN, 'incident'))).status).toBe(200);
    expect(seen).toEqual(['Bearer synthetic-access-1', 'Bearer synthetic-access-2']);
    expect(calls.map((c) => c.form.get('grant_type'))).toEqual(['password', 'refresh_token']);
  });

  it.each([
    ['client id', { clientId: '' }],
    ['client secret', { clientSecret: '' }],
    ['username', { username: '' }],
    ['password', { password: '' }],
  ])('rejects an empty %s', (_n, over) => {
    expect(() =>
      createOAuthPasswordAuth(
        {
          clientId: CLIENT_ID,
          clientSecret: CLIENT_SECRET,
          username: USER,
          password: PASS,
          ...over,
        },
        ctx(),
      ),
    ).toThrow(/must not be empty/);
  });
});

describe('oauth_client_credentials', () => {
  function ccAuth() {
    return createOAuthClientCredentialsAuth(
      { clientId: CLIENT_ID, clientSecret: CLIENT_SECRET },
      ctx(),
    );
  }

  it('requests a token with the client credentials grant and re-requests on expiry', async () => {
    const calls = tokenReplies(ok(1), ok(2));
    const auth = ccAuth();
    expect(auth.mode).toBe('oauth_client_credentials');
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
    expect(Object.fromEntries(calls[0]?.form ?? [])).toEqual({
      grant_type: 'client_credentials',
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });
    clock += 1800_000;
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-2');
    expect(calls[1]?.form.get('grant_type')).toBe('client_credentials');
    expect(lines.some((l) => l.includes('"grant":"client_credentials"'))).toBe(true);
  });

  it('latches after the client is rejected', async () => {
    const calls = tokenReplies(rejected);
    const auth = ccAuth();
    expect((await failure(auth.getAuthHeader())).code).toBe('AUTH_FAILED');
    expect((await failure(auth.getAuthHeader())).message).toMatch(/will not try again/);
    expect(calls).toHaveLength(1);
  });

  it('does not latch on a server error', async () => {
    sn.pool.intercept({ path: TOKEN_PATH, method: 'POST' }).reply(500, '{}', JSON_HEADERS);
    tokenReplies(ok(1));
    const auth = ccAuth();
    expect((await failure(auth.getAuthHeader())).code).toBe('SN_SERVER_ERROR');
    expect(await auth.getAuthHeader()).toBe('Bearer synthetic-access-1');
  });

  it('rejects empty client credentials', () => {
    expect(() =>
      createOAuthClientCredentialsAuth({ clientId: '', clientSecret: CLIENT_SECRET }, ctx()),
    ).toThrow(/clientId/);
  });
});
