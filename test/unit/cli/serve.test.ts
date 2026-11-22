import { mkdtemp, rm, writeFile } from 'node:fs/promises';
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

describe('runServe', () => {
  it('serves the meta tools over stdio and logs to the log stream only', async () => {
    const client = await serve({});
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(['instance_check', 'instance_list', 'permissions_describe']);
    const started = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(started.find((l) => l['msg'] === 'switchboard serving on stdio')).toMatchObject({
      tools: 3,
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
    [{ transport: 'http' }, /not available yet/],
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
