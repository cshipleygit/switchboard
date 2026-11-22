import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import { SnClient } from '../../../src/sn/client.js';
import { SnError } from '../../../src/sn/errors.js';
import { discoverRoles, unknownReasonFor } from '../../../src/server/roles.js';
import {
  createRuntime,
  defaultClientFactory,
  identityOf,
  type ClientFactory,
} from '../../../src/server/runtime.js';
import { captureLogger, loadedFrom } from '../../helpers/mcp.js';
import { JSON_HEADERS, createMockSn } from '../../helpers/mock-sn.js';

const USER_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const BASIC = { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' };

function instance(url = 'https://example1.service-now.com', auth: Record<string, unknown> = BASIC) {
  return { url, environment: 'development', auth };
}

interface Reply {
  readonly user?: unknown[];
  readonly roles?: unknown[];
  readonly fail?: unknown;
  readonly hang?: boolean;
}

/** A stand-in client answering the two identity queries. */
function stubClient(reply: Reply): SnClient {
  const stub = {
    origin: 'https://example1.service-now.com',
    get: (url: URL) => {
      if (reply.hang === true) return new Promise(() => undefined);
      if (reply.fail !== undefined) return Promise.reject(reply.fail as Error);
      const roles = url.pathname.endsWith('/sys_user_has_role');
      const result = roles ? (reply.roles ?? []) : (reply.user ?? [{ sys_id: USER_ID }]);
      return Promise.resolve({ status: 200, headers: {}, body: { result } });
    },
  };
  return stub as unknown as SnClient;
}

function runtimeWith(replies: Record<string, Reply | Error>, extra: Record<string, unknown> = {}) {
  const log = captureLogger();
  const instances = Object.fromEntries(Object.keys(replies).map((a) => [a, instance()]));
  const factory: ClientFactory = (alias) => {
    const r = replies[alias];
    return r instanceof Error ? Promise.reject(r) : Promise.resolve(stubClient(r as Reply));
  };
  const runtime = createRuntime({
    loaded: loadedFrom({ defaultInstance: Object.keys(replies)[0], instances, ...extra }),
    logger: log.logger,
    clientFactory: factory,
  });
  return { runtime, log };
}

describe('discoverRoles (SPEC §4.5)', () => {
  it('records known roles per instance', async () => {
    const { runtime, log } = runtimeWith({
      dev: { roles: [{ 'role.name': 'itil' }] },
      test: { roles: [] },
    });
    const states = await discoverRoles(runtime);
    expect(states.get('dev')).toEqual({ status: 'known', roles: new Set(['itil']) });
    expect(runtime.instance('test').roles).toEqual({ status: 'known', roles: new Set() });
    expect(log.lines).toEqual([]);
  });

  it.each([
    ['401', new SnError('AUTH_FAILED', 'no', { httpStatus: 401 }), 'auth'],
    ['403', new SnError('SN_FORBIDDEN', 'no', { httpStatus: 403 }), 'auth'],
    ['AUTH_REQUIRED', new SnError('AUTH_REQUIRED', 'login'), 'auth'],
    ['5xx', new SnError('SN_SERVER_ERROR', 'boom', { httpStatus: 500 }), 'error'],
    ['other', new Error('socket'), 'error'],
  ])('is unknown on %s, and logs the reason once', async (_label, fail, reason) => {
    const { runtime, log } = runtimeWith({ dev: { fail } });
    expect((await discoverRoles(runtime)).get('dev')).toEqual({ status: 'unknown', reason });
    expect(log.records()).toHaveLength(1);
    expect(log.records()[0]).toMatchObject({ level: 'info', instance: 'dev', reason });
  });

  it('is unknown when the user row is missing or the page is full', async () => {
    const full = Array.from({ length: 500 }, (_, i) => ({ 'role.name': `r${i}` }));
    const { runtime } = runtimeWith({ a: { user: [] }, b: { roles: full } });
    const states = await discoverRoles(runtime);
    expect(states.get('a')).toEqual({ status: 'unknown', reason: 'no_user' });
    expect(states.get('b')).toEqual({ status: 'unknown', reason: 'limit_reached' });
  });

  it('is unknown when the client cannot be built (unresolved secret)', async () => {
    const { runtime } = runtimeWith({
      dev: new ConfigError('CONFIG_SECRET_UNRESOLVED', 'env:SYNTH_PW is not set'),
    });
    expect((await discoverRoles(runtime)).get('dev')).toEqual({
      status: 'unknown',
      reason: 'auth',
    });
  });

  it('shares one budget: slow instances time out, fast ones are kept', async () => {
    const { runtime } = runtimeWith({
      fast: { roles: [{ 'role.name': 'itil' }] },
      slow: { hang: true },
    });
    const states = await discoverRoles(runtime, { budgetMs: 20 });
    expect(states.get('fast')?.status).toBe('known');
    expect(states.get('slow')).toEqual({ status: 'unknown', reason: 'timeout' });
  });

  it('makes no calls when roleFilter is off', async () => {
    const { runtime, log } = runtimeWith(
      { dev: { fail: new Error('must not be called') } },
      { roleFilter: 'off' },
    );
    expect((await discoverRoles(runtime)).get('dev')).toEqual({
      status: 'unknown',
      reason: 'role_filter_off',
    });
    expect(log.records()[0]).toMatchObject({ reason: 'role_filter_off' });
  });

  it('never logs role names', async () => {
    const { runtime, log } = runtimeWith({
      a: { roles: [{ 'role.name': 'synthetic_secret_role' }] },
      b: { fail: new Error('x') },
    });
    await discoverRoles(runtime);
    expect(log.lines.join('')).not.toContain('synthetic_secret_role');
  });

  it('uses a real client without retrying a 401', async () => {
    const sn = createMockSn();
    let refreshes = 0;
    const runtime = createRuntime({
      loaded: loadedFrom({ instances: { dev: instance() } }),
      logger: captureLogger().logger,
      clientFactory: () =>
        Promise.resolve(
          sn.client({
            auth: {
              mode: 'oauth_password',
              identity: 'shared',
              getAuthHeader: () => Promise.resolve('Bearer synthetic'),
              onUnauthorized: () => {
                refreshes++;
                return Promise.resolve(true);
              },
            },
          }),
        ),
    });
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/sys_user?'), method: 'GET' })
      .reply(401, {}, JSON_HEADERS);
    expect((await discoverRoles(runtime)).get('dev')).toEqual({
      status: 'unknown',
      reason: 'auth',
    });
    expect(refreshes).toBe(0);
    await sn.close();
  });
});

describe('unknownReasonFor', () => {
  it('maps by HTTP status and code', () => {
    expect(unknownReasonFor(new SnError('SN_BAD_REQUEST', 'x', { httpStatus: 401 }))).toBe('auth');
    expect(unknownReasonFor(new SnError('SN_BAD_REQUEST', 'x', { httpStatus: 403 }))).toBe('auth');
    expect(unknownReasonFor(new SnError('NOT_FOUND', 'x'))).toBe('no_user');
    expect(unknownReasonFor('weird')).toBe('error');
  });
});

describe('createRuntime', () => {
  it('resolves instances and rejects unknown aliases', () => {
    const { runtime } = runtimeWith({ dev: {}, test: {} });
    expect(runtime.instance().alias).toBe('dev');
    expect(runtime.instance('test').alias).toBe('test');
    let error: unknown;
    try {
      runtime.instance('x'.repeat(100));
    } catch (err) {
      error = err;
    }
    expect(error).toBeInstanceOf(SnError);
    expect((error as SnError).code).toBe('INSTANCE_UNKNOWN');
    expect((error as SnError).message.length).toBeLessThan(100);
    expect((error as SnError).hint).toContain('dev, test');
  });

  it('builds each client once and caches failures', async () => {
    let calls = 0;
    const runtime = createRuntime({
      loaded: loadedFrom({ instances: { dev: instance() } }),
      logger: captureLogger().logger,
      clientFactory: () => {
        calls++;
        return Promise.reject(new Error('nope'));
      },
    });
    await expect(runtime.instance().client()).rejects.toThrow('nope');
    await expect(runtime.instance().client()).rejects.toThrow('nope');
    expect(calls).toBe(1);
  });

  it('reports roles as unknown before discovery, and holds hidden tools', () => {
    const { runtime } = runtimeWith({ dev: {} });
    expect(runtime.instance().roles.status).toBe('unknown');
    runtime.setHiddenTools([{ name: 'x', reason: 'tier', detail: 'd' }]);
    expect(runtime.hiddenTools).toEqual([{ name: 'x', reason: 'tier', detail: 'd' }]);
  });

  it('computes tier states, production and identity', () => {
    const runtime = createRuntime({
      loaded: loadedFrom({
        defaultInstance: 'prod',
        instances: {
          prod: {
            ...instance(),
            environment: 'production',
            tiers: ['write'],
            production: { allowTiers: ['write'] },
          },
          user: instance('https://example2.service-now.com', {
            mode: 'oauth_user',
            clientId: 'synthetic-client',
          }),
        },
      }),
      logger: captureLogger().logger,
    });
    expect(runtime.instance('prod')).toMatchObject({ production: true, identity: 'shared' });
    expect(runtime.instance('prod').tierState.active).toEqual(['read', 'write']);
    expect(runtime.instance('user').identity).toBe('per-user');
    expect(runtime.profiles).toEqual(['standard']);
    expect(identityOf(runtime.instance('user').config)).toBe('per-user');
  });
});

describe('defaultClientFactory', () => {
  it('resolves env references and builds a client for the instance', async () => {
    const factory = defaultClientFactory(captureLogger().logger, undefined, {
      SYNTH_PW: 'synthetic-password-value',
    });
    const loaded = loadedFrom({ instances: { dev: instance() } });
    const client = await factory('dev', loaded.config.instances['dev'] as never);
    expect(client).toBeInstanceOf(SnClient);
    expect(client.origin).toBe('https://example1.service-now.com');
    expect(client.auth.mode).toBe('basic');
  });

  it('fails with a ConfigError for a missing variable', async () => {
    const factory = defaultClientFactory(captureLogger().logger, undefined, {});
    const loaded = loadedFrom({ instances: { dev: instance() } });
    await expect(factory('dev', loaded.config.instances['dev'] as never)).rejects.toBeInstanceOf(
      ConfigError,
    );
  });
});
