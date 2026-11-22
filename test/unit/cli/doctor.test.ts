import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { MockAgent, getGlobalDispatcher, setGlobalDispatcher, type Dispatcher } from 'undici';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../src/cli/main.js';
import type { PathContext } from '../../../src/config/paths.js';
import { JSON_HEADERS } from '../../helpers/mock-sn.js';

const ORIGIN = 'https://example1.service-now.com';
const PASSWORD = 'synthetic-doctor-pw-5d2c';
const USER_ID = 'a'.repeat(32);

let dir: string;
let configPath: string;
let ctx: PathContext;
let out: string;
let err: string;
let original: Dispatcher;
let agent: MockAgent;

function config(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    credentialStore: 'file',
    instances: {
      dev: {
        url: ORIGIN,
        environment: 'development',
        auth: { mode: 'basic', username: 'svc', password: 'env:DOCTOR_PW' },
        tiers: ['write'],
        ...extra,
      },
    },
  });
}

beforeEach(async () => {
  // A fresh agent per test: interceptors here are persistent.
  original = getGlobalDispatcher();
  agent = new MockAgent();
  agent.disableNetConnect();
  setGlobalDispatcher(agent);
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-doctor-'));
  configPath = path.join(dir, 'config.json');
  ctx = { platform: 'linux', env: {}, homedir: dir };
  out = '';
  err = '';
  await writeFile(configPath, config());
});
afterEach(async () => {
  await agent.close();
  setGlobalDispatcher(original);
  await rm(dir, { recursive: true, force: true });
});

function doctor(args: string[], env: NodeJS.ProcessEnv = { DOCTOR_PW: PASSWORD }): Promise<number> {
  return main(['doctor', '--config', configPath, ...args], {
    env,
    pathContext: ctx,
    io: { out: (t) => (out += t), err: (t) => (err += t) },
  });
}

function pool() {
  return agent.get(ORIGIN);
}

/** Answers every GET the doctor makes, keyed by a path fragment. */
function serve(
  handlers: Record<string, { status?: number; body?: unknown }>,
  seen: string[] = [],
): string[] {
  pool()
    .intercept({ path: (p) => p.startsWith('/api/'), method: 'GET' })
    .reply((opts) => {
      seen.push(opts.path);
      const key = Object.keys(handlers).find((k) => opts.path.includes(k));
      const h =
        key === undefined ? { status: 404, body: { error: { message: 'No' } } } : handlers[key]!;
      return {
        statusCode: h.status ?? 200,
        data: JSON.stringify(h.body ?? { result: [] }),
        responseOptions: JSON_HEADERS,
      };
    })
    .persist();
  return seen;
}

const HEALTHY = {
  '/sys_user?': { body: { result: [{ sys_id: USER_ID, user_name: 'svc', name: 'Svc' }] } },
  sys_user_has_role: {
    body: { result: [{ 'role.name': 'itil' }, { 'role.name': 'sn_cicd.sys_ci_automation' }] },
  },
  '/sn_chg_rest/': { body: { result: [] } },
  '/sn_sc/': { body: { result: [] } },
  '/sn_km_api/': {
    status: 400,
    body: { error: { message: 'Requested URI does not represent any resource' } },
  },
  sys_atf_test: { body: { result: [] } },
  sys_properties: { body: { result: [{ value: 'false' }] } },
};

describe('switchboard doctor', () => {
  it('reports a healthy instance, warns about missing plugins, and never prints the secret', async () => {
    serve(HEALTHY);
    const code = await doctor([]);
    expect(code).toBe(0);
    expect(out).toContain('[ok]   config: valid');
    expect(out).toContain('environment variable DOCTOR_PW is set');
    expect(out).toContain('signed in as svc');
    expect(out).toContain('2 roles');
    expect(out).toContain('SN-CHG (Change Management API): available');
    expect(out).toMatch(/\[warn\] SN-KM .*not available/);
    expect(out).toContain('fall back to the Table API');
    expect(out).toContain('SN-CICD: role sn_cicd.sys_ci_automation is held');
    expect(out).toMatch(/\[warn\] ATF runner property.*sn_atf\.runner\.enabled is false/);
    expect(out).toContain('[warn] credential store: file');
    expect(out).toContain('No failures.');
    expect(out + err).not.toContain(PASSWORD);
  });

  it('a 401 prints the Basic-auth hint, and nothing is retried', async () => {
    const seen = serve({
      '/sys_user?': { status: 401, body: { error: { message: 'User is not authenticated' } } },
    });
    const code = await doctor([]);
    expect(code).toBe(1);
    expect(out).toContain('[FAIL] sign-in refused: AUTH_FAILED');
    expect(out).toContain('Identity type "Machine"');
    expect(out).toContain('Internal Integration User');
    expect(seen.filter((p) => p.includes('sys_user?'))).toHaveLength(1);
    expect(seen).toHaveLength(1); // no probes after a failed sign-in
    expect(out + err).not.toContain(PASSWORD);
  });

  it('a missing secret fails without contacting the instance', async () => {
    const seen = serve(HEALTHY);
    const code = await doctor([], {});
    expect(code).toBe(1);
    expect(out).toContain('environment variable DOCTOR_PW is not set');
    expect(out).toContain('connectivity checks skipped');
    expect(seen).toEqual([]);
  });

  it('an invalid config fails with the JSON path of the problem', async () => {
    await writeFile(
      configPath,
      JSON.stringify({ instances: { dev: { url: 'http://x', environment: 'development' } } }),
    );
    const code = await doctor([]);
    expect(code).toBe(1);
    expect(out).toContain('[FAIL] config: CONFIG_INVALID');
    expect(out).toContain('instances.dev');
  });

  it('an unknown alias fails and lists the configured ones', async () => {
    expect(await doctor(['nope'])).toBe(1);
    expect(out).toContain('unknown instance "nope"');
    expect(out).toContain('configured instances: dev');
  });

  it('a stored oauth_user sign-in is required; otherwise it says how to log in', async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        credentialStore: 'file',
        instances: {
          dev: {
            url: ORIGIN,
            environment: 'development',
            auth: { mode: 'oauth_user', clientId: 'c1' },
          },
        },
      }),
    );
    const seen = serve(HEALTHY);
    expect(await doctor([], {})).toBe(1);
    expect(out).toContain('no stored sign-in for this instance');
    expect(out).toContain('switchboard login dev');
    expect(seen).toEqual([]);
  });

  it('reports the runner property as enabled and a forbidden read as a warning', async () => {
    serve({
      ...HEALTHY,
      sys_properties: { body: { result: [{ value: 'true' }] } },
      sys_atf_test: { status: 403, body: { error: { message: 'Insufficient rights' } } },
    });
    expect(await doctor(['dev'])).toBe(0);
    expect(out).toContain('ATF runner property: sn_atf.runner.enabled is true');
    expect(out).toMatch(/\[warn\] ATF tables: reachable, but this identity is not allowed/);
  });
});
