import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, type GenericEnv } from '../../../helpers/generic.js';

let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv();
});
afterEach(async () => {
  await env.close();
});

const groups = [
  { stats: { count: '4' }, groupby_fields: [{ field: 'priority', value: '2' }] },
  { stats: { count: '27' }, groupby_fields: [{ field: 'priority', value: '1' }] },
  { stats: { count: '12' }, groupby_fields: [{ field: 'priority', value: '3' }] },
];

describe('table_aggregate', () => {
  it('counts without grouping and sends the query', async () => {
    env.on((u) =>
      u.pathname === '/api/now/stats/incident'
        ? json({ result: { stats: { count: '40' } } })
        : undefined,
    );
    const r = await env.call('table_aggregate', { table: 'incident', query: 'active=true' });
    expect(r.data).toMatchObject({ table: 'incident', stats: { count: 40 } });
    const call = env.requests.find((u) => u.pathname === '/api/now/stats/incident');
    expect(call?.searchParams.get('sysparm_count')).toBe('true');
    expect(call?.searchParams.get('sysparm_query')).toBe('active=true');
  });

  it('groups, converts numbers, and sorts groups itself (ServiceNow ignores orderby)', async () => {
    env.on((u) =>
      u.pathname === '/api/now/stats/incident' ? json({ result: groups }) : undefined,
    );
    const r = await env.call('table_aggregate', {
      table: 'incident',
      groupBy: ['priority'],
      orderBy: { by: 'count', desc: true },
    });
    const out = r.data['groups'] as Array<{ group: Record<string, string>; stats: unknown }>;
    expect(r.data['groupCount']).toBe(3);
    expect(out.map((g) => g.stats)).toEqual([{ count: 27 }, { count: 12 }, { count: 4 }]);
    expect(out[0]?.group).toEqual({ priority: '1' });
    const call = env.requests.find((u) => u.pathname === '/api/now/stats/incident');
    expect(call?.searchParams.get('sysparm_group_by')).toBe('priority');
    expect(call?.searchParams.get('sysparm_orderby')).toBeNull();
  });

  it('sorts by a group field ascending and caps the groups with limit', async () => {
    env.on((u) =>
      u.pathname === '/api/now/stats/incident' ? json({ result: groups }) : undefined,
    );
    const r = await env.call('table_aggregate', {
      table: 'incident',
      groupBy: ['priority'],
      orderBy: { by: 'priority' },
      limit: 2,
    });
    const out = r.data['groups'] as Array<{ group: Record<string, string> }>;
    expect(out.map((g) => g.group['priority'])).toEqual(['1', '2']);
    expect(r.data['truncated']).toBe(true);
  });

  it('passes avg, sum, min, max and having; empty sums become null', async () => {
    env.on((u) =>
      u.pathname === '/api/now/stats/incident'
        ? json({
            result: {
              stats: {
                avg: { reassignment_count: '0.9200' },
                sum: { reopen_count: '' },
                min: { number: 'INC0000001' },
                max: { reassignment_count: '2' },
              },
            },
          })
        : undefined,
    );
    const r = await env.call('table_aggregate', {
      table: 'incident',
      count: false,
      avg: ['reassignment_count'],
      sum: ['reopen_count'],
      min: ['number'],
      max: ['reassignment_count'],
      having: 'avg^reassignment_count^>^0',
    });
    expect(r.data['stats']).toEqual({
      avg: { reassignment_count: 0.92 },
      sum: { reopen_count: null },
      min: { number: 'INC0000001' },
      max: { reassignment_count: 2 },
    });
    const call = env.requests.find((u) => u.pathname === '/api/now/stats/incident');
    expect(call?.searchParams.get('sysparm_count')).toBeNull();
    expect(call?.searchParams.get('sysparm_having')).toBe('avg^reassignment_count^>^0');
    expect(call?.searchParams.get('sysparm_avg_fields')).toBe('reassignment_count');
  });

  it.each([
    [{ count: false }, 'count'],
    [{ having: 'count>1' }, 'having'],
    [{ groupBy: ['priority'], orderBy: { by: 'bad value' } }, 'orderBy'],
    [{ groupBy: ['a', 'b', 'c', 'd'] }, 'groupBy'],
  ])('rejects bad input %#', async (extra, argument) => {
    const r = await env.call('table_aggregate', { table: 'incident', ...extra });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(argument);
  });

  it('refuses to group by or total a password field (FIELD_FORBIDDEN)', async () => {
    const e = await env.error('table_aggregate', { table: 'sys_user', groupBy: ['user_password'] });
    expect(e['code']).toBe('FIELD_FORBIDDEN');
    expect(env.requests.some((u) => u.pathname.startsWith('/api/now/stats'))).toBe(false);
  });

  it('rejects an unsafe query with VALIDATION_ERROR', async () => {
    const e = await env.error('table_aggregate', { table: 'incident', query: 'a=javascript:x' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });
});
