import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createLogger, type LogSink } from '../../../src/logging/logger.js';
import { clearKnownSecrets, registerSecret } from '../../../src/logging/redact.js';
import type { SnClient } from '../../../src/sn/client.js';
import { SnError } from '../../../src/sn/errors.js';
import { tableRecordUrl, tableUrl } from '../../../src/sn/urls.js';
import {
  JSON_HEADERS,
  MOCK_AUTH_HEADER,
  MOCK_ORIGIN,
  createMockSn,
  fakeAuth,
  type MockSn,
} from '../../helpers/mock-sn.js';

const SYS_ID = '0123456789abcdef0123456789abcdef';
const LIST = '/api/now/table/incident';

let sn: MockSn;
let client: SnClient;

beforeEach(() => {
  sn = createMockSn();
  client = sn.client();
});

afterEach(async () => {
  clearKnownSecrets();
  await sn.close();
});

async function failure(p: Promise<unknown>): Promise<SnError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(SnError);
    return err as SnError;
  }
  throw new Error('expected an SnError');
}

const netErr = (code: string) => Object.assign(new Error(code), { code });
const listUrl = () => tableUrl(MOCK_ORIGIN, 'incident');

describe('SnClient: success', () => {
  it('sends auth, accept and user-agent headers and parses JSON', async () => {
    let seen: Record<string, string> = {};
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply((opts) => {
      seen = opts.headers as Record<string, string>;
      return {
        statusCode: 200,
        data: { result: [{ number: 'INC0000001' }] },
        responseOptions: { headers: { 'content-type': 'application/json', 'x-total-count': '1' } },
      };
    });
    const res = await client.get<{ result: unknown[] }>(listUrl());
    expect(res.status).toBe(200);
    expect(res.body.result).toHaveLength(1);
    expect(res.headers['x-total-count']).toBe('1');
    expect(res.attempts).toBe(1);
    expect(seen['Authorization'] ?? seen['authorization']).toBe(MOCK_AUTH_HEADER);
    expect(seen['Accept'] ?? seen['accept']).toBe('application/json');
    expect(seen['User-Agent'] ?? seen['user-agent']).toMatch(/^switchboard\//);
  });

  it('sends JSON, form and raw bodies with the right content type', async () => {
    const bodies: Array<{ type: string; body: string }> = [];
    const capture = (opts: { headers?: unknown; body?: unknown }) => {
      const h = opts.headers as Record<string, string>;
      bodies.push({
        type: h['Content-Type'] ?? '',
        body: Buffer.from(opts.body as Uint8Array).toString('utf8'),
      });
      return { statusCode: 201, data: { result: {} }, responseOptions: JSON_HEADERS };
    };
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(capture).times(3);
    await client.request('POST', listUrl(), { body: { json: { short_description: 'x' } } });
    await client.request('POST', listUrl(), {
      body: { form: { grant_type: 'password', a: 'b c' } },
    });
    await client.request('POST', listUrl(), {
      body: { raw: Buffer.from('raw!'), contentType: 'text/plain' },
    });
    expect(bodies).toEqual([
      { type: 'application/json', body: '{"short_description":"x"}' },
      { type: 'application/x-www-form-urlencoded', body: 'grant_type=password&a=b+c' },
      { type: 'text/plain', body: 'raw!' },
    ]);
  });

  it('can skip the Authorization header', async () => {
    let auth: string | undefined;
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply((opts) => {
      auth = (opts.headers as Record<string, string>)['Authorization'];
      return { statusCode: 200, data: {}, responseOptions: JSON_HEADERS };
    });
    await client.request('POST', listUrl(), { authenticate: false, idempotent: true });
    expect(auth).toBeUndefined();
  });

  it('returns null for 204 and empty bodies', async () => {
    sn.pool.intercept({ path: `${LIST}/${SYS_ID}`, method: 'DELETE' }).reply(204, '');
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(200, '', JSON_HEADERS);
    expect(
      (await client.request('DELETE', tableRecordUrl(MOCK_ORIGIN, 'incident', SYS_ID))).body,
    ).toBeNull();
    expect((await client.get(listUrl())).body).toBeNull();
  });

  it('returns raw bytes for binary downloads', async () => {
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(200, Buffer.from([1, 2, 3]), {
      headers: { 'content-type': 'application/octet-stream' },
    });
    const res = await client.get<Buffer>(listUrl(), { responseType: 'binary' });
    expect([...res.body]).toEqual([1, 2, 3]);
  });

  it('flattens repeated response headers', async () => {
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(200, '{}', { headers: { 'content-type': 'application/json', 'x-multi': ['a', 'b'] } });
    expect((await client.get(listUrl())).headers['x-multi']).toBe('a, b');
  });
});

describe('SnClient: refusals', () => {
  it('refuses URLs for another instance', async () => {
    const other = createMockSn();
    const foreign = other.client({ origin: 'https://example2.service-now.com' });
    await expect(foreign.get(listUrl())).rejects.toThrow(/different instance/);
    await other.close();
  });

  it('never follows redirects', async () => {
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(302, '', { headers: { location: 'https://example.invalid/login' } });
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_UNEXPECTED_REDIRECT');
    expect(e.httpStatus).toBe(302);
  });

  it.each([
    ['HTML', 'text/html', '<html>Your instance is hibernating</html>'],
    ['bad JSON', 'application/json', '{not json'],
    ['no content type', '', '{"result":[]}'],
  ])('maps a %s success body to SN_UNAVAILABLE with a hibernation hint', async (_n, type, body) => {
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(200, body, type === '' ? {} : { headers: { 'content-type': type } });
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_UNAVAILABLE');
    expect(e.hint).toMatch(/hibernating/);
  });

  it('caps the response size', async () => {
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(200, 'x'.repeat(2000), JSON_HEADERS);
    const e = await failure(client.get(listUrl(), { maxBytes: 1000 }));
    expect(e.code).toBe('RESULT_TOO_LARGE');
    const small = sn.client({ maxResponseBytes: 10 });
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(200, 'x'.repeat(20), JSON_HEADERS);
    expect((await failure(small.get(listUrl()))).code).toBe('RESULT_TOO_LARGE');
  });
});

describe('SnClient: HTTP errors', () => {
  it('maps error statuses with the ServiceNow detail', async () => {
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(
        403,
        { error: { message: 'User Not Authorized', detail: 'ACL' }, status: 'failure' },
        JSON_HEADERS,
      );
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_FORBIDDEN');
    expect(e.snError).toEqual({ message: 'User Not Authorized', detail: 'ACL' });
  });

  it('reads 404 by endpoint kind and tolerates non-JSON error bodies', async () => {
    sn.pool
      .intercept({ path: `${LIST}/${SYS_ID}`, method: 'GET' })
      .reply(404, '<html/>', { headers: { 'content-type': 'text/html' } });
    const e = await failure(
      client.get(tableRecordUrl(MOCK_ORIGIN, 'incident', SYS_ID), { kind: 'record' }),
    );
    expect(e.code).toBe('NOT_FOUND');
    expect(e.snError).toBeUndefined();
  });

  it('maps 401 to AUTH_FAILED with no retry for Basic auth', async () => {
    let calls = 0;
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(() => {
        calls++;
        return {
          statusCode: 401,
          data: { error: { message: 'User is not authenticated' } },
          responseOptions: JSON_HEADERS,
        };
      })
      .persist();
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('AUTH_FAILED');
    expect(calls).toBe(1);
  });

  it('retries once after a successful credential refresh, then gives up', async () => {
    let refreshes = 0;
    const c = sn.client({
      auth: fakeAuth({ onUnauthorized: () => Promise.resolve(++refreshes === 1) }),
    });
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(401, {}, JSON_HEADERS);
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(201, { result: {} }, JSON_HEADERS);
    expect((await c.request('POST', listUrl(), { body: { json: {} } })).status).toBe(201);

    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(401, {}, JSON_HEADERS).times(2);
    const e = await failure(
      sn
        .client({
          auth: fakeAuth({ identity: 'per-user', onUnauthorized: () => Promise.resolve(true) }),
        })
        .get(listUrl()),
    );
    expect(e.code).toBe('AUTH_REQUIRED');
  });
});

describe('SnClient: auth header on 401', () => {
  it('passes the rejected Authorization value to onUnauthorized', async () => {
    const rejected: Array<string | undefined> = [];
    const c = sn.client({
      auth: fakeAuth({
        onUnauthorized: (h) => {
          rejected.push(h);
          return Promise.resolve(false);
        },
      }),
    });
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(401, {}, JSON_HEADERS);
    expect((await failure(c.get(listUrl()))).code).toBe('AUTH_FAILED');
    expect(rejected).toEqual([MOCK_AUTH_HEADER]);
  });

  it('never calls onUnauthorized for unauthenticated requests', async () => {
    let called = false;
    const c = sn.client({
      auth: fakeAuth({
        onUnauthorized: () => {
          called = true;
          return Promise.resolve(true);
        },
      }),
    });
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(401, {}, JSON_HEADERS);
    const e = await failure(
      c.request('POST', listUrl(), { body: { form: {} }, authenticate: false }),
    );
    expect(e.code).toBe('AUTH_FAILED');
    expect(called).toBe(false);
  });
});

describe('SnClient: retries', () => {
  it('retries GET on 503 and honours Retry-After', async () => {
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(503, '', { headers: { 'retry-after': '2' } });
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(502, '');
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(200, { result: [] }, JSON_HEADERS);
    const res = await client.get(listUrl());
    expect(res.attempts).toBe(3);
    expect(sn.sleeps).toEqual([2000, 500]);
  });

  it('gives up after three attempts', async () => {
    sn.pool.intercept({ path: LIST, method: 'GET' }).reply(504, '').times(3);
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_SERVER_ERROR');
    expect(sn.sleeps).toHaveLength(2);
  });

  it('retries GET on network errors, then reports SN_UNAVAILABLE', async () => {
    sn.pool.intercept({ path: LIST, method: 'GET' }).replyWithError(netErr('ECONNRESET')).times(3);
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_UNAVAILABLE');
    expect(e.message).toMatch(/connection to instance dev failed/);
    expect(sn.sleeps).toHaveLength(2);
  });

  it('retries a write after 429', async () => {
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(429, '');
    sn.pool.intercept({ path: LIST, method: 'POST' }).reply(201, { result: {} }, JSON_HEADERS);
    expect((await client.request('POST', listUrl(), { body: { json: {} } })).attempts).toBe(2);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'] as const)(
    'does not retry %s on 503',
    async (method) => {
      sn.pool.intercept({ path: LIST, method }).reply(503, '');
      const e = await failure(client.request(method, listUrl(), { body: { json: {} } }));
      expect(e.code).toBe('SN_SERVER_ERROR');
      expect(sn.sleeps).toEqual([]);
    },
  );

  it('retries a write whose connection never opened, then reports nothing was sent', async () => {
    sn.pool
      .intercept({ path: LIST, method: 'POST' })
      .replyWithError(netErr('ECONNREFUSED'))
      .times(3);
    const e = await failure(client.request('POST', listUrl(), { body: { json: {} } }));
    expect(e.code).toBe('SN_UNAVAILABLE');
    expect(e.message).toMatch(/nothing was sent/);
    expect(sn.sleeps).toHaveLength(2);
  });

  it.each(['POST', 'PATCH', 'DELETE'] as const)(
    'reports TIMEOUT_UNKNOWN_OUTCOME for a %s whose connection dropped',
    async (method) => {
      sn.pool.intercept({ path: LIST, method }).replyWithError(netErr('ECONNRESET'));
      const e = await failure(client.request(method, listUrl(), { body: { json: {} } }));
      expect(e.code).toBe('TIMEOUT_UNKNOWN_OUTCOME');
      expect(e.message).toMatch(/dropped/);
      expect(e.hint).toMatch(/Look the record up/);
      expect(sn.sleeps).toEqual([]);
    },
  );

  it('reports a fatal TLS error without retrying', async () => {
    sn.pool.intercept({ path: LIST, method: 'GET' }).replyWithError(netErr('CERT_HAS_EXPIRED'));
    const e = await failure(client.get(listUrl()));
    expect(e.code).toBe('SN_UNAVAILABLE');
    expect(e.message).toMatch(/Secure connection/);
    expect(sn.sleeps).toEqual([]);
  });
});

describe('SnClient: timeouts', () => {
  it('times out a write and never retries it', async () => {
    const c = sn.client({ timeouts: { readMs: 1000, writeMs: 30 } });
    sn.pool
      .intercept({ path: LIST, method: 'PATCH' })
      .reply(200, { result: {} }, JSON_HEADERS)
      .delay(200);
    const e = await failure(c.request('PATCH', listUrl(), { body: { json: { work_notes: 'x' } } }));
    expect(e.code).toBe('TIMEOUT_UNKNOWN_OUTCOME');
    expect(e.message).toMatch(/timed out/);
    expect(sn.sleeps).toEqual([]);
  });

  it('times out a read, retries it, then reports SN_UNAVAILABLE', async () => {
    const c = sn.client({ timeouts: { readMs: 30, writeMs: 1000 } });
    sn.pool
      .intercept({ path: LIST, method: 'GET' })
      .reply(200, { result: [] }, JSON_HEADERS)
      .delay(200)
      .times(3);
    const e = await failure(c.get(listUrl()));
    expect(e.code).toBe('SN_UNAVAILABLE');
    expect(e.message).toMatch(/did not answer in time/);
    expect(sn.sleeps).toHaveLength(2);
  });
});

describe('SnClient: logging', () => {
  it('logs redacted request lines at debug level only', async () => {
    const lines: string[] = [];
    const sink: LogSink = { write: (c) => lines.push(c) };
    registerSecret('synthetic-secret-Qq19');
    const debug = sn.client({ logger: createLogger({ level: 'debug', stream: sink }) });
    const info = sn.client({ logger: createLogger({ level: 'info', stream: sink }) });
    sn.pool
      .intercept({ path: (p) => p.startsWith(LIST), method: 'GET' })
      .reply(200, { result: [] }, JSON_HEADERS)
      .times(2);
    const url = tableUrl(MOCK_ORIGIN, 'incident', {
      sysparm_query: 'short_description=synthetic-secret-Qq19',
      access_token: 'abc',
    });
    await debug.get(url);
    await info.get(url);
    expect(lines).toHaveLength(1);
    const line = JSON.parse(lines[0] as string) as Record<string, unknown>;
    expect(line).toMatchObject({
      level: 'debug',
      msg: 'sn request',
      instance: 'dev',
      method: 'GET',
      path: LIST,
      status: 200,
      attempt: 1,
    });
    expect(lines[0]).not.toContain('synthetic-secret-Qq19');
    expect(lines[0]).not.toContain('access_token=abc');
    expect(lines[0]).not.toContain(MOCK_AUTH_HEADER);
  });
});

describe('SnClient: defaults', () => {
  it('uses real timers and the global dispatcher when not injected', async () => {
    const { SnClient } = await import('../../../src/sn/client.js');
    const { getGlobalDispatcher } = await import('undici');
    const global = getGlobalDispatcher() as import('undici').MockAgent;
    global.get(MOCK_ORIGIN).intercept({ path: LIST, method: 'GET' }).reply(503, '');
    global
      .get(MOCK_ORIGIN)
      .intercept({ path: LIST, method: 'GET' })
      .reply(200, { result: [] }, JSON_HEADERS);
    const c = new SnClient({
      alias: 'dev',
      origin: MOCK_ORIGIN,
      environment: 'development',
      auth: fakeAuth(),
      timeouts: { readMs: 1000, writeMs: 1000 },
      retryPolicy: { maxAttempts: 2, baseDelayMs: 1, factor: 1, maxRetryAfterMs: 1 },
    });
    expect((await c.get(listUrl())).attempts).toBe(2);
  });
});
