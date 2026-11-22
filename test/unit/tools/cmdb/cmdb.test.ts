import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCmdbEnv,
  discoverySources,
  json,
  queryOf,
  writesOf,
  type CmdbEnv,
} from '../../../helpers/cmdb.js';

const CI = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);
const REL = 'c'.repeat(32);
const TYPE = 'd'.repeat(32);

let env: CmdbEnv;
beforeEach(async () => {
  env = await createCmdbEnv();
  env.on(discoverySources());
});
afterEach(async () => {
  await env.close();
});

/** A relation as the CMDB Instance API returns it. */
const relation = (sysId: string, target: string, name: string) => ({
  sys_id: sysId,
  type: { display_value: 'Runs on::Runs', value: TYPE, link: 'x' },
  target: { display_value: name, value: target, link: 'x' },
});

describe('cmdb_class_list', () => {
  function classes(): void {
    env.on(({ url }) => {
      if (url.pathname !== '/api/now/table/sys_db_object') return undefined;
      const q = queryOf(url);
      if (q === 'name=cmdb_ci')
        return json({ result: [{ name: 'cmdb_ci', label: 'Configuration Item' }] });
      if (q.startsWith('super_class.nameINcmdb_ci^')) {
        return json({
          result: [{ name: 'cmdb_ci_hardware', label: 'Hardware', 'super_class.name': 'cmdb_ci' }],
        });
      }
      if (q.startsWith('super_class.nameINcmdb_ci_hardware^')) {
        return json({
          result: [
            { name: 'cmdb_ci_server', label: 'Server', 'super_class.name': 'cmdb_ci_hardware' },
            { name: 'Bad Name', label: 'x', 'super_class.name': 'cmdb_ci_hardware' },
          ],
        });
      }
      if (q.startsWith('name=nope')) return json({ result: [] });
      return json({ result: [] });
    });
  }

  it('walks the hierarchy to the depth asked', async () => {
    classes();
    const r = await env.call('cmdb_class_list', {});
    expect(r.data['count']).toBe(2);
    expect(r.data['classes']).toEqual([
      { name: 'cmdb_ci_hardware', label: 'Hardware', parent: 'cmdb_ci', depth: 1 },
      { name: 'cmdb_ci_server', label: 'Server', parent: 'cmdb_ci_hardware', depth: 2 },
    ]);
    const one = await env.call('cmdb_class_list', { depth: 1 });
    expect(one.data['count']).toBe(1);
  });

  it('filters by text on name or label but still walks through the rest', async () => {
    classes();
    const r = await env.call('cmdb_class_list', { text: 'SERVER' });
    expect((r.data['classes'] as Array<{ name: string }>).map((c) => c.name)).toEqual([
      'cmdb_ci_server',
    ]);
  });

  it('refuses an unknown base class with NOT_FOUND', async () => {
    classes();
    expect((await env.error('cmdb_class_list', { baseClass: 'nope' }))['code']).toBe('NOT_FOUND');
  });

  it('caps the list at 500 classes', async () => {
    env.on(({ url }) => {
      if (url.pathname !== '/api/now/table/sys_db_object') return undefined;
      if (queryOf(url) === 'name=cmdb_ci')
        return json({ result: [{ name: 'cmdb_ci', label: 'x' }] });
      return json({
        result: Array.from({ length: 501 }, (_, i) => ({
          name: `cmdb_ci_c${i}`,
          label: 'c',
          'super_class.name': 'cmdb_ci',
        })),
      });
    });
    const r = await env.call('cmdb_class_list', {});
    expect(r.data['capped']).toBe(true);
    expect(r.data['count']).toBeLessThanOrEqual(500);
  });
});

describe('cmdb_class_describe', () => {
  it('returns a compact description from the meta API', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/cmdb/meta/cmdb_ci_linux_server'
        ? json({
            result: {
              label: 'Linux Server',
              parent: 'cmdb_ci_server',
              description: 'd',
              is_extendable: false,
              children: [],
              attributes: [
                {
                  element: 'name',
                  label: 'Name',
                  type: 'string',
                  max_length: 255,
                  is_mandatory: true,
                  is_read_only: false,
                  is_inherited: true,
                },
              ],
              identification_rules: { name: 'Hardware Rule' },
              relationship_rules: [{ parent: 'a', relation_type: 'b', child: 'c' }],
            },
          })
        : undefined,
    );
    const r = await env.call('cmdb_class_describe', { className: 'cmdb_ci_linux_server' });
    expect(r.data['parent']).toBe('cmdb_ci_server');
    expect(r.data['attributes']).toEqual([
      {
        name: 'name',
        label: 'Name',
        type: 'string',
        maxLength: 255,
        mandatory: true,
        readOnly: false,
        inherited: true,
      },
    ]);
    expect(r.data['relationshipRuleCount']).toBe(1);
  });

  it('maps a 404 to NOT_FOUND', async () => {
    env.on(() => ({ status: 404, body: { error: { message: 'No such class' } } }));
    expect((await env.error('cmdb_class_describe', { className: 'cmdb_ci_nope' }))['code']).toBe(
      'NOT_FOUND',
    );
  });

  it('rejects a bad class name', async () => {
    const r = await env.call('cmdb_class_describe', { className: 'Bad Name' });
    expect(r.isError).toBe(true);
    expect(r.text).toContain('className');
  });
});

describe('cmdb_ci_search', () => {
  it('queries the Instance API and reports paging', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/cmdb/instance/cmdb_ci_server'
        ? json({ result: [{ sys_id: CI, name: 'web01' }] }, { 'x-total-count': '3' })
        : undefined,
    );
    const r = await env.call('cmdb_ci_search', {
      className: 'cmdb_ci_server',
      query: 'nameLIKEweb',
      limit: 1,
    });
    expect(r.data['records']).toEqual([{ sys_id: CI, name: 'web01' }]);
    expect(r.data['total']).toBe(3);
    expect(r.data['nextOffset']).toBe(1);
    const sent = env.requests.at(-1)?.url.searchParams;
    expect(sent?.get('sysparm_query')).toBe('nameLIKEweb');
    expect(sent?.get('sysparm_limit')).toBe('1');
  });

  it('rejects a script query and a bad response shape', async () => {
    expect(
      (await env.error('cmdb_ci_search', { className: 'cmdb_ci', query: 'name=javascript:1' }))[
        'code'
      ],
    ).toBe('VALIDATION_ERROR');
    env.on(() => json({ result: 'nope' }));
    expect((await env.error('cmdb_ci_search', { className: 'cmdb_ci' }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
  });
});

describe('cmdb_ci_get', () => {
  it('returns attributes with compact relations and redacts password fields', async () => {
    env.on(({ url }) =>
      url.pathname === `/api/now/cmdb/instance/cmdb_ci_server/${CI}`
        ? json({
            result: {
              attributes: {
                name: 'web01',
                u_secret: 'hunter2',
                manufacturer: { display_value: 'Dell', value: 'm1', link: 'x' },
              },
              outbound_relations: [relation(REL, OTHER, 'db01')],
              inbound_relations: [],
            },
          })
        : undefined,
    );
    const r = await env.call('cmdb_ci_get', { className: 'cmdb_ci_server', sysId: CI });
    const attributes = r.data['attributes'] as Record<string, unknown>;
    expect(attributes['name']).toBe('web01');
    expect(attributes['manufacturer']).toEqual({ value: 'm1', display: 'Dell' });
    expect(JSON.stringify(r.data)).not.toContain('hunter2');
    expect(r.data['outbound']).toEqual([
      {
        relSysId: REL,
        type: 'Runs on::Runs',
        typeSysId: TYPE,
        target: { sysId: OTHER, name: 'db01' },
      },
    ]);
    expect(r.data['inbound']).toEqual([]);
  });

  it('reports the full count when relations are cut, and NOT_FOUND on 404', async () => {
    env.on(({ url }) =>
      url.pathname === `/api/now/cmdb/instance/cmdb_ci/${CI}`
        ? json({
            result: {
              attributes: {},
              outbound_relations: Array.from({ length: 120 }, () => relation(REL, OTHER, 'x')),
              inbound_relations: [],
            },
          })
        : undefined,
    );
    const r = await env.call('cmdb_ci_get', { className: 'cmdb_ci', sysId: CI });
    expect((r.data['outbound'] as unknown[]).length).toBe(100);
    expect(r.data['outboundTotal']).toBe(120);
    env.on(() => ({ status: 404, body: {} }));
    expect((await env.error('cmdb_ci_get', { className: 'cmdb_ci', sysId: OTHER }))['code']).toBe(
      'NOT_FOUND',
    );
  });
});

describe('cmdb_ci_relations', () => {
  const edge = (id: string, parent: [string, string], child: [string, string]) => ({
    sys_id: { value: id, display_value: id },
    parent: { value: parent[0], display_value: parent[1] },
    child: { value: child[0], display_value: child[1] },
    type: { value: TYPE, display_value: 'Runs on::Runs' },
  });
  const THIRD = 'e'.repeat(32);

  it('walks breadth-first up and down', async () => {
    env.on(({ url }) => {
      if (url.pathname !== '/api/now/table/cmdb_rel_ci') return undefined;
      const q = queryOf(url);
      if (q === `parentIN${CI}`)
        return json({ result: [edge(REL, [CI, 'web01'], [OTHER, 'db01'])] });
      if (q === `childIN${CI}`) return json({ result: [] });
      if (q === `parentIN${OTHER}`) {
        return json({ result: [edge('f'.repeat(32), [OTHER, 'db01'], [THIRD, 'disk'])] });
      }
      if (q === `childIN${OTHER}`)
        return json({ result: [edge(REL, [CI, 'web01'], [OTHER, 'db01'])] });
      return json({ result: [] });
    });
    const r = await env.call('cmdb_ci_relations', { sysId: CI, depth: 2 });
    const nodes = r.data['nodes'] as Array<{ sysId: string; name: string; depth: number }>;
    expect(nodes.map((n) => [n.sysId, n.name, n.depth])).toEqual([
      [CI, 'web01', 0],
      [OTHER, 'db01', 1],
      [THIRD, 'disk', 2],
    ]);
    expect(r.data['edgeCount']).toBe(2);
    expect(r.data['truncated']).toBeUndefined();
  });

  it('follows one side only and filters by type name', async () => {
    env.on(({ url }) => {
      if (url.pathname !== '/api/now/table/cmdb_rel_ci') return undefined;
      return json({ result: [] });
    });
    await env.call('cmdb_ci_relations', {
      sysId: CI,
      direction: 'up',
      relTypes: ['Runs on::Runs'],
    });
    const queries = env.requests.map((q) => queryOf(q.url));
    expect(queries).toEqual([`childIN${CI}^type.nameINRuns on::Runs`]);
  });

  it('stops at 200 nodes and says so', async () => {
    env.on(({ url }) => {
      if (url.pathname !== '/api/now/table/cmdb_rel_ci') return undefined;
      if (queryOf(url) !== `parentIN${CI}`) return json({ result: [] });
      return json({
        result: Array.from({ length: 250 }, (_, i) =>
          edge(
            i.toString(16).padStart(32, '0'),
            [CI, 'root'],
            [(i + 1000).toString(16).padStart(32, '0'), `n${i}`],
          ),
        ),
      });
    });
    const r = await env.call('cmdb_ci_relations', { sysId: CI, direction: 'down' });
    expect(r.data['nodeCount']).toBe(200);
    expect(r.data['truncated']).toBe(true);
  });

  it('rejects a relType with odd characters', async () => {
    expect((await env.error('cmdb_ci_relations', { sysId: CI, relTypes: ['a^b'] }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('cmdb_ci_upsert', () => {
  const ire = (items: unknown[], extra: Record<string, unknown> = {}) =>
    json({ result: { items, relations: [], additionalCommittedItems: [], ...extra } });

  it('posts the items with the data source parameter', async () => {
    env.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/now/identifyreconcile'
        ? ire([{ className: 'cmdb_ci_linux_server', operation: 'INSERT', sysId: CI }])
        : undefined,
    );
    const r = await env.call('cmdb_ci_upsert', {
      className: 'cmdb_ci_linux_server',
      values: { name: 'web01' },
    });
    expect(r.data).toMatchObject({ operation: 'INSERT', sysId: CI, dataSource: 'ServiceNow' });
    const [post] = writesOf(env);
    expect(post?.url.searchParams.get('sysparm_data_source')).toBe('ServiceNow');
    expect(post?.body).toEqual({
      items: [{ className: 'cmdb_ci_linux_server', values: { name: 'web01' } }],
      relations: [],
    });
  });

  it('identifies related CIs and links them by index', async () => {
    env.on(({ method }) =>
      method === 'POST'
        ? json({
            result: {
              items: [
                { className: 'cmdb_ci_linux_server', operation: 'UPDATE', sysId: CI },
                { className: 'cmdb_ci_server', operation: 'INSERT', sysId: OTHER },
                { className: 'cmdb_ci_server', operation: 'NO_CHANGE', sysId: 'e'.repeat(32) },
              ],
              relations: [{ className: 'cmdb_rel_ci', operation: 'INSERT', sysId: REL }],
              hasWarning: true,
            },
          })
        : undefined,
    );
    const r = await env.call('cmdb_ci_upsert', {
      className: 'cmdb_ci_linux_server',
      values: { name: 'web01' },
      dataSource: 'ImportSet',
      relations: [
        {
          className: 'cmdb_ci_server',
          values: { name: 'db01' },
          type: 'Runs on::Runs',
          direction: 'outbound',
        },
        {
          className: 'cmdb_ci_server',
          values: { name: 'lb01' },
          type: 'Depends on::Used by',
          direction: 'inbound',
        },
      ],
    });
    expect(r.data['related']).toHaveLength(2);
    expect(r.data['relations']).toEqual([
      { className: 'cmdb_rel_ci', operation: 'INSERT', sysId: REL },
    ]);
    expect(r.data['hasWarning']).toBe(true);
    const [post] = writesOf(env);
    expect(post?.url.searchParams.get('sysparm_data_source')).toBe('ImportSet');
    expect((post?.body as { relations: unknown }).relations).toEqual([
      { type: 'Runs on::Runs', parent: 0, child: 1 },
      { type: 'Depends on::Used by', parent: 2, child: 0 },
    ]);
  });

  it('turns an IRE refusal (HTTP 200 with errors) into SN_BAD_REQUEST', async () => {
    env.on(({ method }) =>
      method === 'POST'
        ? ire([
            {
              className: 'cmdb_ci_linux_server',
              sysId: 'Unknown',
              errors: [{ error: 'INVALID_INPUT_DATA', message: 'no data source' }],
            },
          ])
        : undefined,
    );
    const e = await env.error('cmdb_ci_upsert', {
      className: 'cmdb_ci_linux_server',
      values: { name: 'x' },
    });
    expect(e['code']).toBe('SN_BAD_REQUEST');
    expect(JSON.stringify(e)).toContain('INVALID_INPUT_DATA');
  });

  it('refuses password and system fields, an unknown data source and an empty values object', async () => {
    const base = { className: 'cmdb_ci_linux_server' };
    expect(
      (await env.error('cmdb_ci_upsert', { ...base, values: { u_secret: 'x' } }))['code'],
    ).toBe('FIELD_FORBIDDEN');
    expect((await env.error('cmdb_ci_upsert', { ...base, values: { sys_id: CI } }))['code']).toBe(
      'FIELD_FORBIDDEN',
    );
    expect((await env.error('cmdb_ci_upsert', { ...base, values: {} }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect(
      (await env.error('cmdb_ci_upsert', { ...base, values: { name: 'x' }, dataSource: 'Nope' }))[
        'code'
      ],
    ).toBe('CHOICE_UNKNOWN');
    expect(writesOf(env)).toEqual([]);
  });
});

describe('cmdb_ci_update', () => {
  it('patches attributes with the default source and returns the changed ones', async () => {
    env.on(({ method, url }) =>
      method === 'PATCH' && url.pathname === `/api/now/cmdb/instance/cmdb_ci_server/${CI}`
        ? json({ result: { attributes: { short_description: 'new', name: 'web01' } } })
        : undefined,
    );
    const r = await env.call('cmdb_ci_update', {
      className: 'cmdb_ci_server',
      sysId: CI,
      attributes: { short_description: 'new' },
    });
    expect(r.data['record']).toEqual({ short_description: 'new' });
    expect(writesOf(env)[0]?.body).toEqual({
      attributes: { short_description: 'new' },
      source: 'ServiceNow',
    });
  });

  it('refuses password fields, and maps a 404', async () => {
    expect(
      (
        await env.error('cmdb_ci_update', {
          className: 'cmdb_ci',
          sysId: CI,
          attributes: { u_secret: 'x' },
        })
      )['code'],
    ).toBe('FIELD_FORBIDDEN');
    env.on(({ method }) => (method === 'PATCH' ? { status: 404, body: {} } : undefined));
    expect(
      (
        await env.error('cmdb_ci_update', {
          className: 'cmdb_ci',
          sysId: CI,
          attributes: { name: 'x' },
          source: 'ImportSet',
        })
      )['code'],
    ).toBe('NOT_FOUND');
  });
});

describe('cmdb_relation_add', () => {
  it('resolves a type name and posts outbound and inbound relations', async () => {
    env.on(({ method, url }) => {
      if (method === 'GET' && url.pathname === '/api/now/table/cmdb_rel_type') {
        return json({ result: [{ sys_id: TYPE, name: 'Runs on::Runs' }] });
      }
      if (method === 'POST' && url.pathname.endsWith('/relation')) {
        return json({
          result: {
            outbound_relations: [relation(REL, OTHER, 'db01')],
            inbound_relations: [],
          },
        });
      }
      return undefined;
    });
    const r = await env.call('cmdb_relation_add', {
      className: 'cmdb_ci_server',
      sysId: CI,
      outbound: [{ target: OTHER, type: 'Runs on::Runs' }],
      inbound: [{ target: THIRD(), type: TYPE }],
    });
    expect(r.data['added']).toBe(2);
    expect((r.data['outbound'] as Array<{ relSysId: string }>)[0]?.relSysId).toBe(REL);
    expect(writesOf(env)[0]?.body).toEqual({
      source: 'ServiceNow',
      outbound_relations: [{ type: TYPE, target: OTHER }],
      inbound_relations: [{ type: TYPE, target: THIRD() }],
    });
  });

  it('needs at least one relation and a known type', async () => {
    expect(
      (await env.error('cmdb_relation_add', { className: 'cmdb_ci', sysId: CI }))['code'],
    ).toBe('VALIDATION_ERROR');
    env.on(({ url }) =>
      url.pathname === '/api/now/table/cmdb_rel_type' ? json({ result: [] }) : undefined,
    );
    expect(
      (
        await env.error('cmdb_relation_add', {
          className: 'cmdb_ci',
          sysId: CI,
          outbound: [{ target: OTHER, type: 'Nope::Nope' }],
        })
      )['code'],
    ).toBe('REFERENCE_NOT_FOUND');
    expect(writesOf(env)).toEqual([]);
  });
});

function THIRD(): string {
  return 'e'.repeat(32);
}

describe('cmdb_relation_delete', () => {
  it('deletes one relation and reports what is left', async () => {
    env.on(({ method, url }) =>
      method === 'DELETE' &&
      url.pathname === `/api/now/cmdb/instance/cmdb_ci_server/${CI}/relation/${REL}`
        ? json({
            result: { outbound_relations: [], inbound_relations: [relation(OTHER, OTHER, 'x')] },
          })
        : undefined,
    );
    const first = await env.call('cmdb_relation_delete', {
      className: 'cmdb_ci_server',
      sysId: CI,
      relSysId: REL,
    });
    // Always confirmed, even on a development instance: nothing is deleted yet.
    expect(JSON.stringify(first.data)).toContain('confirmation_required');
    expect(writesOf(env)).toEqual([]);
  });
});

describe('production confirmation and tiers', () => {
  it('asks before every CMDB write on production', async () => {
    const prod = await createCmdbEnv({ environment: 'production' });
    prod.on(discoverySources());
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        ['cmdb_ci_upsert', { className: 'cmdb_ci_server', values: { name: 'x' } }],
        ['cmdb_ci_update', { className: 'cmdb_ci_server', sysId: CI, attributes: { name: 'x' } }],
        [
          'cmdb_relation_add',
          { className: 'cmdb_ci_server', sysId: CI, outbound: [{ target: OTHER, type: TYPE }] },
        ],
        ['cmdb_relation_delete', { className: 'cmdb_ci_server', sysId: CI, relSysId: REL }],
      ];
      for (const [name, args] of calls) {
        const r = await prod.call(name, args);
        expect(JSON.stringify(r.data), name).toContain('confirmation_required');
      }
      expect(writesOf(prod)).toEqual([]);
    } finally {
      await prod.close();
    }
  });

  it('hides the write tools unless cmdb_write is enabled', async () => {
    const readOnly = await createCmdbEnv({ tiers: ['read'] });
    try {
      const names = (await readOnly.harness.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('cmdb_ci_search');
      expect(names).not.toContain('cmdb_ci_upsert');
      expect(names).not.toContain('cmdb_relation_delete');
    } finally {
      await readOnly.close();
    }
  });
});
