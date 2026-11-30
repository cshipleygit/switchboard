/**
 * In-process MCP tests (SPEC §15.2): the SDK client talks to the real server factory over an
 * in-memory pair, on both protocol eras (2026-07-28 via server/discover, 2025-11-25 via
 * initialize). ServiceNow is a MockAgent with synthetic data.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { SnError } from '../../../src/sn/errors.js';
import { defineTool, instanceInput, type ToolDefinition } from '../../../src/server/define-tool.js';
import type { ClientFactory } from '../../../src/server/runtime.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';
import { startHarness, type ElicitHandler, type Harness } from '../../helpers/mcp.js';
import { JSON_HEADERS, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

const USER_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const BASIC = { mode: 'basic', username: 'synthetic.user', password: 'env:SYNTH_PW' };

const CONFIG = {
  defaultInstance: 'dev',
  profiles: ['admin'],
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: BASIC,
      tiers: ['write'],
    },
    prod: {
      url: 'https://example2.service-now.com',
      environment: 'production',
      auth: BASIC,
      tiers: ['write'],
      production: { allowTiers: ['write'] },
    },
    ro: { url: 'https://example3.service-now.com', environment: 'test', auth: BASIC, tiers: [] },
  },
};

const input = z.object({ instance: instanceInput, id: z.string().describe('Synthetic id.') });
let runs = 0;

const commitTool = defineTool({
  name: 'thing_commit',
  title: 'Commit thing',
  description: 'Commits a synthetic thing.',
  group: 'updateset',
  tier: 'write',
  alwaysConfirm: true,
  inputSchema: input,
  summary: (args) => ({ action: 'Commit thing', target: `thing ${args.id}`, irreversible: true }),
  handler: (args) => {
    runs++;
    return Promise.resolve({ committed: args.id });
  },
});

const tableUpdate = defineTool({
  name: 'thing_update',
  title: 'Update record',
  description: 'Updates a synthetic record.',
  group: 'generic_write',
  tier: 'by_table',
  inputSchema: input,
  handler: (args, ctx) => {
    const stop = ctx.gate({
      tiers: ['write'],
      summary: () => ({ action: 'Update record', target: args.id, irreversible: false }),
    });
    if (stop !== undefined) return Promise.resolve(stop);
    runs++;
    return Promise.resolve({ updated: args.id, instance: ctx.instance.alias });
  },
});

const forbiddenTool = defineTool({
  name: 'incident_close',
  title: 'Close incident',
  description: 'Closes a synthetic incident.',
  group: 'incident',
  tier: 'read',
  requiredRoles: ['itil'],
  inputSchema: z.object({ instance: instanceInput }),
  handler: () => Promise.reject(new SnError('SN_FORBIDDEN', 'Forbidden', { httpStatus: 403 })),
});

const boomTool = defineTool({
  name: 'thing_boom',
  title: 'Boom',
  description: 'Fails unexpectedly.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput }),
  handler: () => Promise.reject(new Error('synthetic internal failure')),
});

const bigTool = defineTool({
  name: 'thing_big',
  title: 'Big',
  description: 'Returns too much.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput }),
  handler: () => Promise.resolve({ blob: 'x'.repeat(300_000) }),
});

const TOOLS: readonly ToolDefinition[] = [
  ...ALL_TOOLS,
  commitTool,
  tableUpdate,
  forbiddenTool,
  boomTool,
  bigTool,
];

let sn: MockSn;
let harness: Harness | undefined;

/** dev answers from the mock (roles: knowledge only); other instances can't authenticate. */
function clientFactory(): ClientFactory {
  return (alias) =>
    alias === 'dev'
      ? Promise.resolve(sn.client({ alias }))
      : Promise.reject(new SnError('AUTH_REQUIRED', 'synthetic: sign in first'));
}

function mockIdentity(roles: string[] = ['knowledge']): void {
  sn.pool
    .intercept({ path: (p) => p.startsWith('/api/now/table/sys_user?'), method: 'GET' })
    .reply(
      200,
      { result: [{ sys_id: USER_ID, user_name: 'synthetic.user', name: 'Synthetic User' }] },
      JSON_HEADERS,
    )
    .persist();
  sn.pool
    .intercept({ path: (p) => p.startsWith('/api/now/table/sys_user_has_role?'), method: 'GET' })
    .reply(200, { result: roles.map((r) => ({ 'role.name': r })) }, JSON_HEADERS)
    .persist();
}

beforeEach(() => {
  runs = 0;
  sn = createMockSn();
});

afterEach(async () => {
  await harness?.close();
  harness = undefined;
  await sn.close();
});

type CallResult = Awaited<ReturnType<Harness['client']['callTool']>>;

function structured(r: CallResult): Record<string, unknown> {
  return r.structuredContent as Record<string, unknown>;
}

function errorOf(r: CallResult): Record<string, unknown> {
  expect(r.isError).toBe(true);
  return structured(r)['error'] as Record<string, unknown>;
}

function text(r: CallResult): string {
  const first = (r.content as Array<{ type: string; text?: string }>)[0];
  return first?.text ?? '';
}

describe.each(['modern', 'legacy'] as const)('MCP over stdio (%s era)', (era) => {
  async function start(extra: { elicit?: ElicitHandler; config?: unknown } = {}): Promise<Harness> {
    mockIdentity();
    harness = await startHarness({
      config: extra.config ?? CONFIG,
      tools: TOOLS,
      clientFactory: clientFactory(),
      era,
      ...(extra.elicit === undefined ? {} : { elicit: extra.elicit }),
    });
    return harness;
  }

  it('lists tools sorted by name, with annotations and inputs', async () => {
    const h = await start();
    const { tools } = await h.client.listTools();
    const names = tools.map((t) => t.name);
    expect(names).toEqual([...names].sort());
    expect(names).toContain('instance_list');
    const list = tools.find((t) => t.name === 'instance_list');
    expect(list?.annotations).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    expect(Object.keys(list?.inputSchema.properties ?? {})).toEqual(['instance']);
    const commit = tools.find((t) => t.name === 'thing_commit');
    expect(commit?.annotations?.destructiveHint).toBe(true);
    expect(Object.keys(commit?.inputSchema.properties ?? {})).toContain('confirmToken');
  });

  it('instance_list returns structured content and the same JSON as text', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'instance_list', arguments: {} });
    expect(r.isError).toBeFalsy();
    const data = structured(r);
    expect(JSON.parse(text(r))).toEqual(data);
    expect(data['defaultInstance']).toBe('dev');
    const instances = data['instances'] as Array<Record<string, unknown>>;
    expect(instances.map((i) => i['alias'])).toEqual(['dev', 'prod', 'ro']);
    expect(instances[0]).toMatchObject({
      url: 'https://example1.service-now.com',
      environment: 'development',
      default: true,
      authMode: 'basic',
      identity: 'shared',
      tiers: ['read', 'write'],
    });
    expect(String(instances[0]?.['warning'])).toMatch(/Shared identity/);
    expect(JSON.stringify(data)).not.toContain('SYNTH_PW');

    const one = await h.client.callTool({ name: 'instance_list', arguments: { instance: 'ro' } });
    expect((structured(one)['instances'] as unknown[]).length).toBe(1);
  });

  it('returns the SPEC §7.7 error envelope for an unknown instance', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'instance_list', arguments: { instance: 'nope' } });
    expect(errorOf(r)).toMatchObject({ code: 'INSTANCE_UNKNOWN' });
    expect(text(r)).toMatch(/^Error INSTANCE_UNKNOWN: /);
    expect(text(r)).toMatch(/Hint: Use one of: dev, prod, ro/);
  });

  it('instance_check reports the identity, roles and round trip', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'instance_check', arguments: {} });
    expect(r.isError).toBeFalsy();
    expect(structured(r)).toMatchObject({
      instance: 'dev',
      environment: 'development',
      identity: 'shared',
      user: { sysId: USER_ID, userName: 'synthetic.user', name: 'Synthetic User' },
      roles: ['knowledge'],
      roleCount: 1,
      rolesTruncated: false,
    });
    expect(typeof structured(r)['roundTripMs']).toBe('number');
  });

  it('instance_check surfaces auth errors as tool errors', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'instance_check', arguments: { instance: 'prod' } });
    expect(errorOf(r)).toMatchObject({ code: 'AUTH_REQUIRED' });
  });

  it('permissions_describe reports tiers, production rules, roles and hidden tools', async () => {
    const h = await start({ config: { ...CONFIG, profiles: ['minimal'] } });
    const r = await h.client.callTool({ name: 'permissions_describe', arguments: {} });
    const data = structured(r);
    expect(data).toMatchObject({ profiles: ['minimal'], readOnly: false, roleFilter: 'on' });
    const [dev, prod, ro] = data['instances'] as Array<Record<string, unknown>>;
    expect(dev?.['roles']).toEqual({ status: 'known', count: 1 });
    expect(prod?.['roles']).toMatchObject({ status: 'unknown', reason: 'auth' });
    expect(prod?.['productionRules']).toMatchObject({
      allowTiers: ['write'],
      allowProductionElevated: false,
      flag: '--allow-production-elevated',
    });
    expect(dev?.['productionRules']).toBeUndefined();
    const blocked = (ro?.['tiers'] as { blocked: Array<Record<string, unknown>> }).blocked;
    expect(blocked.find((b) => b['tier'] === 'write')).toMatchObject({
      code: 'TIER_DISABLED',
      reason: 'not_enabled',
    });
    const hidden = data['hiddenTools'] as Array<Record<string, unknown>>;
    expect(hidden.find((x) => x['name'] === 'thing_commit')).toMatchObject({ reason: 'profile' });
  });

  it('token confirmation: confirmation_required, then the identical call proceeds once', async () => {
    const h = await start();
    const first = await h.client.callTool({ name: 'thing_commit', arguments: { id: 'T1' } });
    expect(first.isError).toBeFalsy();
    const data = structured(first);
    expect(data).toMatchObject({ status: 'confirmation_required' });
    expect(Object.keys(data).sort()).toEqual(['confirmToken', 'expiresAt', 'status', 'summary']);
    expect(String(data['summary'])).toMatch(
      /^Confirm thing_commit on instance dev \(development\)/,
    );
    expect(text(first)).toMatch(/original request does not count as agreement/);
    expect(text(first)).toMatch(/Only after they reply that they agree, repeat the identical call/);
    expect(runs).toBe(0);

    const token = String(data['confirmToken']);
    const ok = await h.client.callTool({
      name: 'thing_commit',
      arguments: { id: 'T1', confirmToken: token },
    });
    expect(structured(ok)).toEqual({ committed: 'T1' });
    expect(runs).toBe(1);

    const again = await h.client.callTool({
      name: 'thing_commit',
      arguments: { id: 'T1', confirmToken: token },
    });
    expect(errorOf(again)).toMatchObject({ code: 'CONFIRMATION_INVALID', reason: 'used' });

    const changed = await h.client.callTool({
      name: 'thing_commit',
      arguments: { id: 'T2', confirmToken: token },
    });
    expect(errorOf(changed)).toMatchObject({ code: 'CONFIRMATION_INVALID' });
    expect(runs).toBe(1);
  });

  it('elicitation confirmation: an accepting form response proceeds', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const h = await start({
      elicit: (params) => {
        seen.push(params);
        return Promise.resolve({ action: 'accept', content: { confirm: true } });
      },
    });
    const r = await h.client.callTool({ name: 'thing_commit', arguments: { id: 'T1' } });
    expect(structured(r)).toEqual({ committed: 'T1' });
    expect(runs).toBe(1);
    expect(seen).toHaveLength(1);
    expect(String(seen[0]?.['message'])).toMatch(/^Confirm thing_commit on instance dev/);
    expect(seen[0]?.['requestedSchema']).toMatchObject({
      type: 'object',
      properties: { confirm: { type: 'boolean' } },
      required: ['confirm'],
    });
  });

  it.each([
    [{ action: 'decline' }],
    [{ action: 'cancel' }],
    [{ action: 'accept', content: { confirm: false } }],
  ])('elicitation confirmation: %o is a normal declined result', async (answer) => {
    const h = await start({ elicit: () => Promise.resolve(answer) });
    const r = await h.client.callTool({ name: 'thing_commit', arguments: { id: 'T1' } });
    expect(r.isError).toBeFalsy();
    expect(structured(r)).toMatchObject({ status: 'declined' });
    expect(text(r)).toMatch(/Nothing was changed/);
    expect(runs).toBe(0);
  });

  it('gates call-time tiers: writes run on dev, confirm on production, fail on read-only', async () => {
    const h = await start();
    const dev = await h.client.callTool({ name: 'thing_update', arguments: { id: 'R1' } });
    expect(structured(dev)).toEqual({ updated: 'R1', instance: 'dev' });

    const prod = await h.client.callTool({
      name: 'thing_update',
      arguments: { id: 'R1', instance: 'prod' },
    });
    expect(structured(prod)).toMatchObject({ status: 'confirmation_required' });
    expect(String(structured(prod)['summary'])).toContain('PRODUCTION instance prod');

    const ro = await h.client.callTool({
      name: 'thing_update',
      arguments: { id: 'R1', instance: 'ro' },
    });
    expect(errorOf(ro)).toMatchObject({ code: 'TIER_DISABLED', tier: 'write', instance: 'ro' });
    expect(runs).toBe(1);
  });

  it('names the missing roles on a 403 when the identity is known to lack them', async () => {
    const h = await start();
    const dev = await h.client.callTool({ name: 'incident_close', arguments: {} });
    expect(errorOf(dev)).toMatchObject({ code: 'SN_FORBIDDEN', httpStatus: 403 });
    expect(String(errorOf(dev)['hint'])).toMatch(/^Your roles on dev don't include itil or admin/);

    // prod's roles are unknown, so the generic 403 stays as it is.
    const prod = await h.client.callTool({
      name: 'incident_close',
      arguments: { instance: 'prod' },
    });
    expect(errorOf(prod)['hint']).toBeUndefined();
  });

  it('reports unexpected failures without leaking the internal message', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'thing_boom', arguments: {} });
    expect(errorOf(r)).toMatchObject({ code: 'INTERNAL_ERROR' });
    expect(text(r)).not.toContain('synthetic internal failure');
    expect(h.log.lines.join('')).toContain('tool failed unexpectedly');
  });

  it('refuses results over maxResultBytes', async () => {
    const h = await start();
    const r = await h.client.callTool({ name: 'thing_big', arguments: {} });
    expect(errorOf(r)).toMatchObject({ code: 'RESULT_TOO_LARGE' });
  });

  it('writes one redacted audit line per call', async () => {
    const h = await start();
    await h.client.callTool({ name: 'instance_list', arguments: {} });
    await h.client.callTool({ name: 'instance_list', arguments: { instance: 'nope' } });
    const audits = h.log.records().filter((l) => l['audit'] === true);
    expect(audits.map((a) => [a['tool'], a['instance'], a['outcome']])).toEqual([
      ['instance_list', 'dev', 'ok'],
      ['instance_list', '-', 'INSTANCE_UNKNOWN'],
    ]);
  });
});

describe('role filter at registration (SPEC §2.5 step 3)', () => {
  const ONE = {
    profiles: ['admin'],
    instances: {
      dev: { url: 'https://example1.service-now.com', environment: 'development', auth: BASIC },
    },
  };

  it('hides a tool whose required roles the only instance lacks', async () => {
    mockIdentity(['knowledge']);
    harness = await startHarness({ config: ONE, tools: TOOLS, clientFactory: clientFactory() });
    const names = (await harness.client.listTools()).tools.map((t) => t.name);
    expect(names).not.toContain('incident_close');
    const r = await harness.client.callTool({ name: 'permissions_describe', arguments: {} });
    const hidden = structured(r)['hiddenTools'] as Array<Record<string, unknown>>;
    expect(hidden.find((h) => h['name'] === 'incident_close')).toMatchObject({
      reason: 'missing_role',
      requiredRoles: ['itil'],
    });
  });

  it('shows it when the identity holds the role, holds admin, or the filter is off', async () => {
    for (const [roles, config] of [
      [['itil'], ONE],
      [['admin'], ONE],
      [['knowledge'], { ...ONE, roleFilter: 'off' }],
    ] as const) {
      sn = createMockSn();
      mockIdentity([...roles]);
      harness = await startHarness({ config, tools: TOOLS, clientFactory: clientFactory() });
      const names = (await harness.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('incident_close');
      await harness.close();
      harness = undefined;
      await sn.close();
    }
    sn = createMockSn();
  });
});
