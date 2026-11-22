import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  HIERARCHY_MAX_DEPTH,
  TableClassifier,
  deniedTableError,
  isAtfTable,
  isDenylisted,
  isElevatedByName,
} from '../../../src/permissions/classifier.js';
import type { SnClient } from '../../../src/sn/client.js';
import { SnError } from '../../../src/sn/errors.js';
import { ValidationError } from '../../../src/validation/errors.js';
import { JSON_HEADERS, MOCK_ORIGIN, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

/** Synthetic class hierarchy: table → parent ('' = root). */
const PARENTS: Record<string, unknown> = {
  task: '',
  incident: 'task',
  cmdb: '',
  cmdb_ci: 'cmdb',
  cmdb_ci_hardware: 'cmdb_ci',
  cmdb_ci_server: 'cmdb_ci_hardware',
  cmdb_ci_linux_server: 'cmdb_ci_server',
  cmdb_rel_ci: '',
  sys_metadata: '',
  sys_script_client: 'sys_metadata',
  catalog_script_client: 'sys_script_client',
  sys_ui_view: 'sys_metadata',
  oauth_entity: 'sys_metadata',
  oauth_jwt: 'oauth_entity',
  u_custom: 'u_base',
  u_base: '',
  x_app_table: 'task',
  broken_child: 'gone_parent',
  bad_parent: 'Not A Table',
  no_parent_field: undefined,
  null_parent: null,
  loop_a: 'loop_b',
  loop_b: 'loop_a',
};
// A straight chain deeper than the limit: deep_0 → deep_1 → … → deep_25 (root).
for (let i = 0; i < 25; i++) PARENTS[`deep_${i}`] = `deep_${i + 1}`;
PARENTS['deep_25'] = '';
// Exactly the limit: edge_0 … edge_19 (root) is 20 tables.
for (let i = 0; i < HIERARCHY_MAX_DEPTH - 1; i++) PARENTS[`edge_${i}`] = `edge_${i + 1}`;
PARENTS[`edge_${HIERARCHY_MAX_DEPTH - 1}`] = '';

let sn: MockSn;
let requested: string[];

beforeEach(() => {
  sn = createMockSn();
  requested = [];
});
afterEach(async () => {
  await sn.close();
});

function query(path: string): string {
  return new URL(`https://x${path}`).searchParams.get('sysparm_query') ?? '';
}

function interceptDbObject(times = 100, status = 200) {
  sn.pool
    .intercept({ path: (p) => p.startsWith('/api/now/table/sys_db_object'), method: 'GET' })
    .reply((opts) => {
      const name = query(opts.path).replace(/^name=/, '');
      requested.push(name);
      let data: object;
      if (status !== 200) {
        data = {};
      } else if (name === 'renamed') {
        data = { result: [{ name: 'other', 'super_class.name': '' }] };
      } else if (!(name in PARENTS)) {
        data = { result: [] };
      } else {
        const row: Record<string, unknown> = { name };
        if (PARENTS[name] !== undefined) row['super_class.name'] = PARENTS[name];
        data = { result: [row] };
      }
      return { statusCode: status, data, responseOptions: JSON_HEADERS };
    })
    .times(times);
}

describe('static rules', () => {
  it('knows the denylist, including syslog* and *_credentials', () => {
    for (const t of [
      'sys_user_has_password',
      'oauth_entity',
      'sys_dictionary',
      'syslog_transaction',
      'ssh_credentials',
    ]) {
      expect(isDenylisted(t)).toBe(true);
    }
    expect(isDenylisted('incident')).toBe(false);
  });

  it('knows the elevated names and prefixes', () => {
    for (const t of [
      'sys_script_include',
      'sysauto',
      'sys_hub_flow',
      'sys_flow_context',
      'sys_rest_message_fn',
      'sys_soap_message',
    ]) {
      expect(isElevatedByName(t)).toBe(true);
    }
    expect(isElevatedByName('sysauto_script')).toBe(false); // caught by the hierarchy instead
  });

  it('knows the ATF set', () => {
    expect(isAtfTable('sys_atf_step')).toBe(true);
    expect(isAtfTable('atf_input_variable')).toBe(true);
    expect(isAtfTable('atf_output_variable')).toBe(true);
    expect(isAtfTable('sys_variable_value')).toBe(false);
  });

  it('classifies by name without calling ServiceNow', async () => {
    const c = new TableClassifier(sn.client());
    expect(await c.classify('oauth_credential')).toEqual({
      table: 'oauth_credential',
      tier: 'denied',
      reason: 'denylist',
    });
    expect((await c.classify('sys_atf_step')).tier).toBe('atf');
    expect((await c.classify('atf_input_variable')).reason).toBe('atf_set');
    expect(await c.classify('sys_properties')).toEqual({
      table: 'sys_properties',
      tier: 'elevated',
      reason: 'elevated_set',
    });
    expect(requested).toEqual([]);
  });

  it('sys_variable_value is atf only for ATF step rows', async () => {
    const c = new TableClassifier(sn.client());
    expect(
      await c.classify('sys_variable_value', { variableValueDocument: 'sys_atf_step' }),
    ).toEqual({
      table: 'sys_variable_value',
      tier: 'atf',
      reason: 'atf_variable_value',
    });
    expect(
      (await c.classify('sys_variable_value', { variableValueDocument: 'wf_context' })).tier,
    ).toBe('elevated');
    expect((await c.classify('sys_variable_value')).reason).toBe('variable_value_other');
  });

  it('rejects an invalid table name', async () => {
    const c = new TableClassifier(sn.client());
    await expect(c.classify('Bad Name')).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('hierarchy rules', () => {
  it.each([
    ['incident', 'write', 'default', ['incident', 'task']],
    ['u_custom', 'write', 'default', ['u_custom', 'u_base']],
    ['x_app_table', 'write', 'default', ['x_app_table', 'task']],
    [
      'cmdb_ci_linux_server',
      'cmdb_write',
      'cmdb',
      ['cmdb_ci_linux_server', 'cmdb_ci_server', 'cmdb_ci_hardware', 'cmdb_ci', 'cmdb'],
    ],
    ['cmdb', 'cmdb_write', 'cmdb', ['cmdb']],
    ['cmdb_rel_ci', 'cmdb_write', 'cmdb', ['cmdb_rel_ci']],
    [
      'catalog_script_client',
      'elevated',
      'elevated_extension',
      ['catalog_script_client', 'sys_script_client', 'sys_metadata'],
    ],
    ['sys_ui_view', 'elevated', 'sys_metadata', ['sys_ui_view', 'sys_metadata']],
    ['oauth_jwt', 'denied', 'denylist_extension', ['oauth_jwt', 'oauth_entity', 'sys_metadata']],
    [
      `edge_0`,
      'write',
      'default',
      Array.from({ length: HIERARCHY_MAX_DEPTH }, (_, i) => `edge_${i}`),
    ],
  ])('%s → %s (%s)', async (table, tier, reason, hierarchy) => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    expect(await c.classify(table)).toEqual({ table, tier, reason, hierarchy });
  });

  it.each([
    ['nope', 'table_not_found'],
    ['renamed', 'table_not_found'],
    ['broken_child', 'hierarchy_unknown'],
    ['bad_parent', 'hierarchy_unknown'],
    ['no_parent_field', 'hierarchy_unknown'],
    ['null_parent', 'hierarchy_unknown'],
    ['loop_a', 'hierarchy_unknown'],
    ['deep_0', 'hierarchy_unknown'],
  ])('%s fails closed (%s)', async (table, reason) => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    expect(await c.classify(table)).toEqual({ table, tier: 'elevated', reason });
  });

  it('fails closed on a ServiceNow error, keeps the code, and does not cache it', async () => {
    interceptDbObject(1, 403);
    const c = new TableClassifier(sn.client());
    expect(await c.classify('incident')).toEqual({
      table: 'incident',
      tier: 'elevated',
      reason: 'hierarchy_unknown',
      errorCode: 'SN_FORBIDDEN',
    });
    interceptDbObject();
    expect((await c.classify('incident')).tier).toBe('write');
    expect(requested).toEqual(['incident', 'incident', 'task']);
  });

  it('fails closed on a non-ServiceNow error, without a code', async () => {
    const client = {
      origin: MOCK_ORIGIN,
      get: () => Promise.reject(new TypeError('boom')),
    } as unknown as SnClient;
    const c = new TableClassifier(client);
    expect(await c.classify('incident')).toEqual({
      table: 'incident',
      tier: 'elevated',
      reason: 'hierarchy_unknown',
    });
  });
});

describe('cache', () => {
  it('reuses parent links across tables and expires them after the TTL', async () => {
    interceptDbObject();
    let now = 1_000;
    const c = new TableClassifier(sn.client(), { ttlMs: 100, now: () => now });
    await c.classify('cmdb_ci_server');
    await c.classify('cmdb_ci_linux_server');
    expect(requested).toEqual([
      'cmdb_ci_server',
      'cmdb_ci_hardware',
      'cmdb_ci',
      'cmdb',
      'cmdb_ci_linux_server',
    ]);
    expect(c.cacheSize).toBe(5);
    now += 100;
    requested = [];
    await c.classify('cmdb_ci');
    expect(requested).toEqual(['cmdb_ci', 'cmdb']);
  });

  it('shares one lookup between concurrent callers', async () => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    const [a, b] = await Promise.all([c.classify('incident'), c.classify('incident')]);
    expect(a).toEqual(b);
    expect(requested).toEqual(['incident', 'task']);
  });

  it('is bounded, dropping the oldest entries', async () => {
    interceptDbObject();
    const c = new TableClassifier(sn.client(), { maxTables: 2 });
    await c.classify('cmdb_ci_server'); // 4 links, only 2 kept
    expect(c.cacheSize).toBe(2);
    requested = [];
    await c.classify('cmdb_ci'); // cmdb_ci and cmdb are the newest, still cached
    expect(requested).toEqual([]);
    await c.classify('cmdb_ci_hardware'); // evicted
    expect(requested).toEqual(['cmdb_ci_hardware', 'cmdb_ci', 'cmdb']);
  });

  it('re-caching an existing key keeps the size', async () => {
    interceptDbObject();
    let now = 0;
    const c = new TableClassifier(sn.client(), { ttlMs: 10, maxTables: 2, now: () => now });
    await c.classify('incident');
    now = 20;
    await c.classify('incident');
    expect(c.cacheSize).toBe(2);
  });
});

describe('hierarchy()', () => {
  it('returns the chain', async () => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    expect(await c.hierarchy('incident')).toEqual(['incident', 'task']);
  });

  it('throws NOT_FOUND for a missing table', async () => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    const err = await c.hierarchy('nope').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SnError);
    expect((err as SnError).code).toBe('NOT_FOUND');
    expect((err as SnError).hint).toBe('Check the table name with table_find.');
  });

  it('throws the lookup code, or SN_UNAVAILABLE', async () => {
    interceptDbObject(1, 403);
    const c = new TableClassifier(sn.client());
    await expect(c.hierarchy('incident')).rejects.toMatchObject({ code: 'SN_FORBIDDEN' });
    interceptDbObject();
    await expect(c.hierarchy('loop_a')).rejects.toMatchObject({
      code: 'SN_UNAVAILABLE',
      message: 'Could not read the class hierarchy of table loop_a',
    });
  });
});

describe('passwordFields', () => {
  function interceptDictionary(result: unknown[], status = 200) {
    const queries: string[] = [];
    sn.pool
      .intercept({ path: (p) => p.startsWith('/api/now/table/sys_dictionary'), method: 'GET' })
      .reply((opts) => {
        queries.push(query(opts.path));
        return {
          statusCode: status,
          data: status === 200 ? { result } : {},
          responseOptions: JSON_HEADERS,
        };
      });
    return queries;
  }

  it('reads password and password2 fields over the whole chain, cached', async () => {
    interceptDbObject();
    const queries = interceptDictionary([
      { element: 'user_password' },
      { element: 'api_secret' },
      { element: '' },
      { element: 7 },
    ]);
    const c = new TableClassifier(sn.client());
    expect([...(await c.passwordFields('incident'))].sort()).toEqual([
      'api_secret',
      'user_password',
    ]);
    expect(queries).toEqual([
      'nameINincident,task^internal_type=password^ORinternal_type=password2',
    ]);
    await c.passwordFields('incident');
    expect(queries).toHaveLength(1);
  });

  it('refetches after the TTL', async () => {
    interceptDbObject();
    interceptDictionary([]);
    interceptDictionary([{ element: 'p' }]);
    let now = 0;
    const c = new TableClassifier(sn.client(), { ttlMs: 10, now: () => now });
    expect((await c.passwordFields('task')).size).toBe(0);
    now = 10;
    expect([...(await c.passwordFields('task'))]).toEqual(['p']);
  });

  it('throws when the chain or the dictionary cannot be read, and does not cache failures', async () => {
    interceptDbObject();
    const c = new TableClassifier(sn.client());
    await expect(c.passwordFields('nope')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    interceptDictionary([], 500);
    await expect(c.passwordFields('task')).rejects.toMatchObject({ code: 'SN_SERVER_ERROR' });
    interceptDictionary([{ element: 'p' }]);
    expect([...(await c.passwordFields('task'))]).toEqual(['p']);
  });

  it('keeps a newer cache entry when an older failed lookup settles', async () => {
    interceptDbObject();
    let now = 0;
    const c = new TableClassifier(sn.client(), { ttlMs: 10, now: () => now });
    interceptDictionary([], 500);
    const first = c.passwordFields('task');
    now = 10;
    interceptDictionary([{ element: 'p' }]);
    const second = c.passwordFields('task');
    await expect(first).rejects.toBeInstanceOf(SnError);
    expect([...(await second)]).toEqual(['p']);
    expect(await c.passwordFields('task')).toBe(await second);
  });
});

describe('deniedTableError', () => {
  it('is a TIER_DISABLED tool error naming the table', () => {
    const err = deniedTableError({
      table: 'oauth_jwt',
      tier: 'denied',
      reason: 'denylist_extension',
    });
    expect(err.toPayload()).toMatchObject({
      code: 'TIER_DISABLED',
      message: 'Table oauth_jwt can never be written through switchboard.',
      table: 'oauth_jwt',
      reason: 'denylist_extension',
    });
  });
});
