/**
 * Streamable HTTP transport (SPEC §2.4, §12.6) on a real loopback socket: the guards answered
 * before JSON-RPC, and the SDK client on both protocol eras. The global MockAgent covers undici's
 * global dispatcher only, so the client gets its own `Agent` and the raw requests use node:http.
 */
import { request as httpRequest, type OutgoingHttpHeaders } from 'node:http';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { McpServer } from '@modelcontextprotocol/server';
import { Agent, fetch as undiciFetch } from 'undici';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import { buildRegistry, createServerFactory } from '../../../src/server/create-server.js';
import { createToken } from '../../../src/server/http-guards.js';
import {
  checkHttpOptions,
  startHttp,
  type HttpHandle,
  type HttpOptions,
} from '../../../src/server/http.js';
import { createRuntime } from '../../../src/server/runtime.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';
import { captureLogger, loadedFrom, type LogCapture } from '../../helpers/mcp.js';

const CONFIG = {
  roleFilter: 'off',
  profiles: ['minimal'],
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' },
    },
  },
};

const TOKEN = createToken(() => Buffer.alloc(32, 9));
const OTHER = createToken(() => Buffer.alloc(32, 8));
const realNet = new Agent();

let log: LogCapture;
let handle: HttpHandle | undefined;
let factoryCalls = 0;

function factory(): () => McpServer {
  log = captureLogger();
  const runtime = createRuntime({
    loaded: loadedFrom(CONFIG),
    logger: log.logger,
    clientFactory: () => Promise.reject(new Error('no client in this test')),
    allowProductionElevated: false,
  });
  const registry = buildRegistry(ALL_TOOLS, runtime);
  runtime.setHiddenTools(registry.hidden);
  const inner = createServerFactory(registry, runtime);
  return () => {
    factoryCalls++;
    return inner();
  };
}

async function start(overrides: Partial<HttpOptions> = {}): Promise<HttpHandle> {
  const f = factory();
  handle = await startHttp(f, {
    host: '127.0.0.1',
    port: 0,
    path: '/mcp',
    tokenHashes: [TOKEN.hash],
    allowedOrigins: [],
    logger: log.logger,
    ...overrides,
  });
  factoryCalls = 0;
  return handle;
}

interface RawResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: string;
}

function raw(
  h: HttpHandle,
  opts: {
    method?: string;
    path?: string;
    headers?: OutgoingHttpHeaders;
    body?: string | Buffer;
    chunked?: boolean;
  },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: h.port,
        method: opts.method ?? 'POST',
        path: opts.path ?? '/mcp',
        headers: {
          host: `127.0.0.1:${String(h.port)}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...opts.headers,
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) {
      if (opts.chunked === true) {
        // Several writes without Content-Length: Node sends Transfer-Encoding: chunked.
        const buf = Buffer.from(opts.body);
        for (let i = 0; i < buf.length; i += 256 * 1024) req.write(buf.subarray(i, i + 256 * 1024));
      } else {
        req.write(opts.body);
      }
    }
    req.end();
  });
}

const AUTH = { authorization: `Bearer ${TOKEN.token}` };

function initializeBody(version: string): string {
  return JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: {
      protocolVersion: version,
      capabilities: {},
      clientInfo: { name: 'raw', version: '1' },
    },
  });
}

/** The JSON-RPC message from a JSON or SSE response body. */
function message(body: string): Record<string, unknown> {
  const text = body.trimStart().startsWith('{')
    ? body
    : (body.split('\n').find((l) => l.startsWith('data: ')) ?? '').slice(6);
  return JSON.parse(text) as Record<string, unknown>;
}

async function connect(h: HttpHandle, era: 'auto' | 'legacy'): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(h.url), {
    requestInit: { headers: AUTH },
    // undici's fetch and the DOM fetch type differ only nominally.
    fetch: ((url: string | URL, init?: RequestInit) =>
      undiciFetch(url, { ...(init as object), dispatcher: realNet })) as unknown as typeof fetch,
  });
  const client = new Client(
    { name: 'http-test', version: '1' },
    { versionNegotiation: { mode: era } },
  );
  await client.connect(transport);
  return client;
}

beforeAll(() => {
  // Keep `log` defined for checkHttpOptions-only tests.
  log = captureLogger();
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
});

afterAll(async () => {
  await realNet.close();
});

const ALL_NAMES = [
  'attachment_download',
  'attachment_list',
  'choice_list',
  'instance_check',
  'instance_list',
  'journal_list',
  'permissions_describe',
  'record_lookup',
  'table_aggregate',
  'table_find',
  'table_get',
  'table_query',
  'table_schema',
];

describe('startHttp with the SDK client', () => {
  it.each([
    ['auto', '2026-07-28'],
    ['legacy', '2025-11-25'],
  ] as const)('serves tools on the %s era (protocol %s)', async (era, version) => {
    const h = await start();
    expect(h.url).toBe(`http://127.0.0.1:${String(h.port)}/mcp`);
    const client = await connect(h, era);
    expect(client.getNegotiatedProtocolVersion()).toBe(version);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(ALL_NAMES);
    const result = await client.callTool({ name: 'instance_list', arguments: {} });
    expect(result.isError).not.toBe(true);
    await client.close();
    expect(log.records().some((r) => r['msg'] === 'http request rejected')).toBe(false);
  });

  it.each(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'])(
    'answers a 2025-era initialize for %s with that version and no session id',
    async (version) => {
      const h = await start();
      const res = await raw(h, { headers: AUTH, body: initializeBody(version) });
      expect(res.status).toBe(200);
      expect(res.headers['mcp-session-id']).toBeUndefined();
      const msg = message(res.body);
      expect((msg['result'] as Record<string, unknown>)['protocolVersion']).toBe(version);
    },
  );

  it('answers GET (a 2025 session operation) with 405: there are no sessions', async () => {
    const h = await start();
    const res = await raw(h, { method: 'GET', headers: { ...AUTH, accept: 'text/event-stream' } });
    expect(res.status).toBe(405);
  });
});

describe('startHttp guards', () => {
  it('rejects a request without a token with 401 and WWW-Authenticate, before any JSON-RPC', async () => {
    const h = await start();
    const res = await raw(h, { body: initializeBody('2025-11-25') });
    expect(res.status).toBe(401);
    expect(res.headers['www-authenticate']).toBe('Bearer');
    expect(message(res.body)).toMatchObject({
      error: { message: expect.stringContaining('bearer') },
      id: null,
    });
    expect(factoryCalls).toBe(0);
    const rec = log.records().find((r) => r['msg'] === 'http request rejected');
    expect(rec).toMatchObject({ status: 401, reason: 'auth' });
  });

  it.each([
    ['a wrong token', `Bearer ${OTHER.token}`],
    ['another scheme', `Basic ${TOKEN.token}`],
    ['two values', `Bearer ${TOKEN.token} x`],
  ])('rejects %s with 401', async (_label, header) => {
    const h = await start();
    const res = await raw(h, {
      headers: { authorization: header },
      body: initializeBody('2025-11-25'),
    });
    expect(res.status).toBe(401);
    expect(factoryCalls).toBe(0);
  });

  it('accepts any of several stored tokens', async () => {
    const h = await start({ tokenHashes: [OTHER.hash, TOKEN.hash] });
    const res = await raw(h, { headers: AUTH, body: initializeBody('2025-11-25') });
    expect(res.status).toBe(200);
  });

  it.each([
    ['another name', 'evil.example:PORT'],
    ['a loopback name with another port', 'localhost:1'],
    ['another port', '127.0.0.1:1'],
    ['no port', '127.0.0.1'],
  ])('rejects a Host of %s with 403 (DNS rebinding)', async (_label, host) => {
    const h = await start();
    const res = await raw(h, {
      headers: { ...AUTH, host: host.replace('PORT', String(h.port)) },
      body: initializeBody('2025-11-25'),
    });
    expect(res.status).toBe(403);
    expect(message(res.body)).toMatchObject({
      error: { message: expect.stringContaining('Host') },
    });
    expect(factoryCalls).toBe(0);
  });

  it.each(['localhost:PORT', 'LOCALHOST:PORT', '[::1]:PORT'])(
    'accepts the loopback name %s on a loopback bind (SPEC 1.7)',
    async (host) => {
      const h = await start();
      const res = await raw(h, {
        headers: { ...AUTH, host: host.replace('PORT', String(h.port)) },
        body: initializeBody('2025-11-25'),
      });
      expect(res.status).toBe(200);
    },
  );

  describe('http.allowedHosts (SPEC 1.22)', () => {
    const listed = (h: HttpHandle) => `host.docker.internal:${String(h.port)}`;

    it('accepts a listed Host, case-insensitively, on a loopback bind', async () => {
      const h = await startListed();
      for (const host of [listed(h), listed(h).toUpperCase()]) {
        const res = await raw(h, {
          headers: { ...AUTH, host },
          body: initializeBody('2025-11-25'),
        });
        expect(res.status).toBe(200);
      }
      // The loopback names still work alongside the list.
      const local = await raw(h, { headers: AUTH, body: initializeBody('2025-11-25') });
      expect(local.status).toBe(200);
    });

    it('still requires the token for a listed Host', async () => {
      const h = await startListed();
      const res = await raw(h, {
        headers: { host: listed(h) },
        body: initializeBody('2025-11-25'),
      });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toBe('Bearer');
      expect(factoryCalls).toBe(0);
    });

    it.each([
      ['an unlisted name', 'other.docker.internal:PORT'],
      ['the listed name with another port', 'host.docker.internal:1'],
      ['the listed name without a port', 'host.docker.internal'],
      ['a suffix of the listed name', 'docker.internal:PORT'],
    ])('rejects %s with 403', async (_label, host) => {
      const h = await startListed();
      const res = await raw(h, {
        headers: { ...AUTH, host: host.replace('PORT', String(h.port)) },
        body: initializeBody('2025-11-25'),
      });
      expect(res.status).toBe(403);
      expect(factoryCalls).toBe(0);
    });

    it('keeps the Origin check for a listed Host', async () => {
      const h = await startListed();
      const res = await raw(h, {
        headers: { ...AUTH, host: listed(h), origin: 'http://localhost:5678' },
        body: initializeBody('2025-11-25'),
      });
      expect(res.status).toBe(403);
    });

    it('rejects host.docker.internal when the list is empty (the default)', async () => {
      const h = await start();
      const res = await raw(h, {
        headers: { ...AUTH, host: listed(h) },
        body: initializeBody('2025-11-25'),
      });
      expect(res.status).toBe(403);
    });

    /** Binds a free port, then rebinds it with that port listed. */
    async function startListed(): Promise<HttpHandle> {
      const first = await start();
      const port = first.port;
      await first.close();
      handle = await startHttp(factory(), {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        tokenHashes: [TOKEN.hash],
        allowedOrigins: [],
        allowedHosts: [`host.docker.internal:${String(port)}`],
        logger: log.logger,
      });
      factoryCalls = 0;
      return handle;
    }
  });

  it('rejects a browser Origin by default and allows a listed one', async () => {
    let h = await start();
    const denied = await raw(h, {
      headers: { ...AUTH, origin: 'http://127.0.0.1:3000' },
      body: initializeBody('2025-11-25'),
    });
    expect(denied.status).toBe(403);
    expect(message(denied.body)).toMatchObject({
      error: { message: expect.stringContaining('Origin') },
    });
    await h.close();

    h = await start({ allowedOrigins: ['https://app.example.com'] });
    const allowed = await raw(h, {
      headers: { ...AUTH, origin: 'https://app.example.com' },
      body: initializeBody('2025-11-25'),
    });
    expect(allowed.status).toBe(200);
  });

  it('answers another path with 404, before the token check', async () => {
    const h = await start();
    for (const p of ['/', '/mcp/', '/other', '/MCP']) {
      const res = await raw(h, { path: p, body: '{}' });
      expect(res.status).toBe(404);
    }
    const withQuery = await raw(h, {
      path: '/mcp?x=1',
      headers: AUTH,
      body: initializeBody('2025-11-25'),
    });
    expect(withQuery.status).toBe(200);
  });

  it('rejects a body over 1 MiB with 413, by Content-Length and when chunked', async () => {
    const h = await start();
    const big = `{"jsonrpc":"2.0","id":1,"method":"ping","params":{"pad":"${'x'.repeat(1024 * 1024)}"}}`;
    const declared = await raw(h, { headers: AUTH, body: big });
    expect(declared.status).toBe(413);
    expect(factoryCalls).toBe(0);
    const chunked = await raw(h, { headers: AUTH, body: big, chunked: true });
    expect(chunked.status).toBe(413);
  });

  it('rate-limits per token with 429 and Retry-After', async () => {
    let now = 0;
    const h = await start({
      tokenHashes: [TOKEN.hash, OTHER.hash],
      rateLimit: { perSecond: 1, burst: 2 },
      now: () => now,
    });
    const send = (token: string) =>
      raw(h, { headers: { authorization: `Bearer ${token}` }, body: initializeBody('2025-11-25') });
    expect((await send(TOKEN.token)).status).toBe(200);
    expect((await send(TOKEN.token)).status).toBe(200);
    const limited = await send(TOKEN.token);
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('1');
    expect((await send(OTHER.token)).status).toBe(200);
    now = 1000;
    expect((await send(TOKEN.token)).status).toBe(200);
  });

  it('logs no token values', async () => {
    const h = await start();
    await raw(h, { headers: { authorization: `Bearer ${OTHER.token}` }, body: '{}' });
    await raw(h, { headers: AUTH, body: initializeBody('2025-11-25') });
    const all = log.lines.join('\n');
    expect(all).not.toContain(TOKEN.token);
    expect(all).not.toContain(OTHER.token);
  });

  it('fails to start when the port is taken', async () => {
    const h = await start();
    await expect(
      startHttp(
        () => {
          throw new Error('unused');
        },
        {
          host: '127.0.0.1',
          port: h.port,
          path: '/mcp',
          tokenHashes: [TOKEN.hash],
          allowedOrigins: [],
          logger: log.logger,
        },
      ),
    ).rejects.toMatchObject({ code: 'EADDRINUSE' });
  });
});

describe('checkHttpOptions (SPEC §2.4 bind rules)', () => {
  const base = {
    host: '127.0.0.1',
    port: 8765,
    path: '/mcp',
    tokenHashes: [TOKEN.hash],
    allowedOrigins: [],
  };

  it('accepts the loopback default without warnings', () => {
    expect(checkHttpOptions(base)).toEqual([]);
    expect(checkHttpOptions({ ...base, host: '::1' })).toEqual([]);
    expect(checkHttpOptions({ ...base, host: 'localhost' })).toEqual([]);
    expect(checkHttpOptions({ ...base, allowedHosts: ['host.docker.internal:8765'] })).toEqual([]);
  });

  it.each([
    [{ tokenHashes: [] }, 'token create'],
    [{ path: 'mcp' }, '--path'],
    [{ path: '/mcp?x' }, '--path'],
    [{ port: 70000 }, '--port'],
    [{ port: 1.5 }, '--port'],
    [{ host: '' }, '--host'],
    [{ host: '0.0.0.0', allowRemote: true, behindProxy: true }, 'wildcard'],
    [{ host: '::', allowRemote: true, behindProxy: true }, 'wildcard'],
    [{ host: '192.0.2.10' }, '--allow-remote'],
    [{ host: '192.0.2.10', allowRemote: true }, 'TLS'],
    [
      {
        host: '192.0.2.10',
        allowRemote: true,
        behindProxy: true,
        allowedHosts: ['host.docker.internal:8765'],
      },
      'loopback bind only',
    ],
  ])('refuses %j', (override, text) => {
    let thrown: unknown;
    try {
      checkHttpOptions({ ...base, ...override });
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(ConfigError);
    expect((thrown as ConfigError).code).toBe('CONFIG_INVALID');
    expect((thrown as ConfigError).message).toContain(text);
  });

  it('allows a non-loopback bind with --allow-remote plus TLS or --behind-proxy, with a warning', () => {
    const tls = { cert: Buffer.from('c'), key: Buffer.from('k') };
    for (const extra of [{ tls }, { behindProxy: true }]) {
      const warnings = checkHttpOptions({
        ...base,
        host: '192.0.2.10',
        allowRemote: true,
        ...extra,
      });
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('non-loopback');
    }
  });
});
