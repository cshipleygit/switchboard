import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import type { PathContext } from '../../../src/config/paths.js';
import { main } from '../../../src/cli/main.js';
import { runServe, type ServeHandle } from '../../../src/cli/serve.js';
import type { ServeFlags } from '../../../src/cli/serve.js';
import { SnError } from '../../../src/sn/errors.js';
import { createToken } from '../../../src/server/http-guards.js';

let dir: string;
let ctx: PathContext;
let configPath: string;
let handle: ServeHandle | undefined;
const logs: string[] = [];

const CONFIG = {
  profiles: ['minimal'],
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' },
    },
  },
};

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-serve-'));
  ctx = { platform: 'linux', env: { XDG_CONFIG_HOME: dir }, homedir: dir };
  configPath = path.join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(CONFIG));
  logs.length = 0;
});

afterEach(async () => {
  await handle?.close();
  handle = undefined;
  await rm(dir, { recursive: true, force: true });
});

async function serve(flags: ServeFlags, env: NodeJS.ProcessEnv = {}) {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  handle = await runServe(
    { config: configPath, ...flags },
    {
      env,
      pathContext: ctx,
      loadKeyring: () => Promise.resolve(null),
      logStream: { write: (l: string) => logs.push(l) },
      clientFactory: () => Promise.reject(new SnError('AUTH_REQUIRED', 'synthetic')),
      transport: serverSide,
      roleBudgetMs: 200,
    },
  );
  const client = new Client({ name: 't', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(clientSide);
  return client;
}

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

describe('runServe', () => {
  it('serves the meta tools over stdio and logs to the log stream only', async () => {
    const client = await serve({});
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(ALL_NAMES);
    const started = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(started.find((l) => l['msg'] === 'switchboard serving on stdio')).toMatchObject({
      tools: 13,
      instances: 1,
      profiles: ['minimal'],
    });
    await client.close();
  });

  it('applies --profile, --read-only and --allow-production-elevated', async () => {
    const env: NodeJS.ProcessEnv = {};
    const client = await serve(
      { profile: 'cmdb, developer', readOnly: true, allowProductionElevated: true },
      env,
    );
    expect(handle?.runtime.profiles).toEqual(['cmdb', 'developer']);
    expect(handle?.runtime.readOnly).toBe(true);
    expect(handle?.runtime.allowProductionElevated).toBe(true);
    expect(env['SWITCHBOARD_READ_ONLY']).toBe('1');
    await client.close();
  });

  it.each([
    [{ transport: 'http' }, /token create/],
    [{ transport: 'http', port: '99999' }, /--port/],
    [{ transport: 'http', port: 'abc' }, /--port/],
    [{ transport: 'http', tlsCert: 'c.pem' }, /together/],
    [{ host: '127.0.0.1' }, /--transport http/],
    [{ allowRemote: true }, /--transport http/],
    [{ transport: 'carrier-pigeon' }, /stdio or http/],
    [{ profile: 'standard,root' }, /--profile/],
    [{ profile: ' , ' }, /--profile/],
    [{ logLevel: 'loud' }, /--log-level/],
  ])('rejects bad flags %o', async (flags, message) => {
    const err = await runServe(
      { config: configPath, ...flags },
      { env: {}, pathContext: ctx },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toMatch(message);
  });

  it('accepts --log-level and logs config warnings', async () => {
    const client = await serve({ logLevel: 'debug' }, { SN_INSTANCE_URL: 'https://x' });
    expect(logs.join('')).toContain('SN_* environment variables are ignored');
    await client.close();
  });
});

const SERVE_DEPS = () => ({
  env: {},
  pathContext: ctx,
  loadKeyring: () => Promise.resolve(null),
  logStream: { write: (l: string) => logs.push(l) },
  clientFactory: () => Promise.reject(new SnError('AUTH_REQUIRED', 'synthetic')),
  roleBudgetMs: 200,
});

describe('runServe --transport http', () => {
  const token = createToken(() => Buffer.alloc(32, 3));

  async function writeHttpConfig(): Promise<void> {
    await writeFile(configPath, JSON.stringify({ ...CONFIG, http: { tokenHashes: [token.hash] } }));
  }

  it('listens on loopback, answers with the token, and refuses without it', async () => {
    await writeHttpConfig();
    handle = await runServe({ config: configPath, transport: 'http', port: '0' }, SERVE_DEPS());
    expect(handle.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const started = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(started.find((l) => l['msg'] === 'switchboard serving on http')).toMatchObject({
      url: handle.url,
      tools: 13,
    });
    const url = new URL(handle.url as string);
    const body = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'r', version: '1' },
      },
    });
    expect(await post(url, body, {})).toBe(401);
    expect(await post(url, body, { authorization: `Bearer ${token.token}` })).toBe(200);
  });

  it('reports an unreadable --tls-cert file', async () => {
    await writeHttpConfig();
    const err = await runServe(
      {
        config: configPath,
        transport: 'http',
        tlsCert: path.join(dir, 'missing-cert.pem'),
        tlsKey: path.join(dir, 'missing-key.pem'),
      },
      { env: {}, pathContext: ctx },
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain('--tls-cert');
  });

  it('refuses a non-loopback host without --allow-remote', async () => {
    await writeHttpConfig();
    const err = await runServe(
      { config: configPath, transport: 'http', host: '192.0.2.10', port: '0' },
      SERVE_DEPS(),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect((err as Error).message).toContain('--allow-remote');
  });

  it('passes http.allowedHosts from the config to the Host check (SPEC 1.22)', async () => {
    const port = await freePort();
    await writeFile(
      configPath,
      JSON.stringify({
        ...CONFIG,
        http: { tokenHashes: [token.hash], allowedHosts: [`host.docker.internal:${String(port)}`] },
      }),
    );
    handle = await runServe(
      { config: configPath, transport: 'http', port: String(port) },
      SERVE_DEPS(),
    );
    const url = new URL(handle.url as string);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
    const auth = { authorization: `Bearer ${token.token}` };
    const listed = { ...auth, host: `host.docker.internal:${String(port)}` };
    expect(await post(url, body, { host: listed.host })).toBe(401);
    expect(await post(url, body, listed)).not.toBe(403);
    expect(await post(url, body, { ...auth, host: `other.example:${String(port)}` })).toBe(403);
  });

  it('refuses http.allowedHosts on a non-loopback bind', async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        ...CONFIG,
        http: { tokenHashes: [token.hash], allowedHosts: ['host.docker.internal:8765'] },
      }),
    );
    const err = await runServe(
      {
        config: configPath,
        transport: 'http',
        host: '192.0.2.10',
        port: '0',
        allowRemote: true,
        behindProxy: true,
      },
      SERVE_DEPS(),
    ).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(ConfigError);
    expect((err as Error).message).toContain('loopback bind only');
  });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

function post(url: URL, body: string, headers: Record<string, string>): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: url.port,
        path: url.pathname,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

describe('main: serve is the default command', () => {
  it.each([[[]], [['serve']], [['serve', '--profile', 'minimal', '--read-only']]])(
    'runs serve for %o',
    async (argv) => {
      const calls: ServeFlags[] = [];
      const code = await main(argv, {
        serve: (flags) => {
          calls.push(flags);
          return Promise.resolve();
        },
        io: { out: () => undefined, err: () => undefined },
      });
      expect(code).toBe(0);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.transport).toBe('stdio');
    },
  );

  it('passes the HTTP flags through', async () => {
    const calls: ServeFlags[] = [];
    const argv = [
      'serve',
      '--transport',
      'http',
      '--host',
      '::1',
      '--port',
      '9000',
      '--path',
      '/x',
    ];
    argv.push('--allow-remote', '--tls-cert', 'c.pem', '--tls-key', 'k.pem', '--behind-proxy');
    const code = await main(argv, {
      serve: (flags) => {
        calls.push(flags);
        return Promise.resolve();
      },
      io: { out: () => undefined, err: () => undefined },
    });
    expect(code).toBe(0);
    expect(calls[0]).toMatchObject({
      transport: 'http',
      host: '::1',
      port: '9000',
      path: '/x',
      allowRemote: true,
      tlsCert: 'c.pem',
      tlsKey: 'k.pem',
      behindProxy: true,
    });
  });

  it('reports serve config errors and exits 1', async () => {
    const errors: string[] = [];
    const code = await main(['serve', '--config', path.join(dir, 'missing.json')], {
      env: {},
      pathContext: ctx,
      io: { out: () => undefined, err: (t) => errors.push(t) },
    });
    expect(code).toBe(1);
    expect(errors.join('')).toMatch(/CONFIG_NOT_FOUND/);
  });
});
