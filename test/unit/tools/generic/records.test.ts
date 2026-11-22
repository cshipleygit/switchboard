import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';

const ID = 'a'.repeat(32);
let env: GenericEnv;

afterEach(async () => {
  await env.close();
});

function incidentRows(n: number, pad = 0): unknown[] {
  return Array.from({ length: n }, (_, i) => ({
    number: { value: `INC${String(1000 + i)}`, display_value: `INC${String(1000 + i)}` },
    state: { value: '2', display_value: 'In Progress' },
    short_description: { value: 'x'.repeat(pad), display_value: 'x'.repeat(pad) },
  }));
}

describe('table_query', () => {
  beforeEach(async () => {
    env = await createGenericEnv();
  });

  it('queries, shapes display values, and reports the total and next page', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/incident'
        ? json({ result: incidentRows(2) }, { 'x-total-count': '7' })
        : undefined,
    );
    const r = await env.call('table_query', {
      table: 'incident',
      query: 'active=true',
      orderBy: { field: 'opened_at', desc: true },
      fields: ['number', 'state', 'short_description'],
      limit: 2,
      includeTotal: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      instance: 'dev',
      environment: 'development',
      table: 'incident',
      count: 2,
      total: 7,
      nextOffset: 2,
    });
    const records = r.data['records'] as Array<Record<string, unknown>>;
    expect(records[0]).toEqual({
      number: 'INC1000',
      state: { value: '2', display: 'In Progress' },
      short_description: '',
    });
    const call = env.requests.find((u) => u.pathname === '/api/now/table/incident');
    expect(queryOf(call as URL)).toBe('active=true^ORDERBYDESCopened_at');
    expect(call?.searchParams.get('sysparm_fields')).toBe('number,state,short_description');
    expect(call?.searchParams.get('sysparm_display_value')).toBe('all');
    expect(call?.searchParams.get('sysparm_limit')).toBe('2');
  });

  it('omits total unless asked, and uses the configured default limit', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/incident'
        ? json({ result: incidentRows(1) }, { 'x-total-count': '1' })
        : undefined,
    );
    const r = await env.call('table_query', { table: 'incident', orderBy: { field: 'number' } });
    expect(r.data['total']).toBeUndefined();
    expect(r.data['nextOffset']).toBeUndefined();
    const call = env.requests.find((u) => u.pathname === '/api/now/table/incident');
    expect(call?.searchParams.get('sysparm_limit')).toBe('20');
    expect(queryOf(call as URL)).toBe('ORDERBYnumber');
  });

  it('caps the limit at maxRecords', async () => {
    await env.close();
    env = await createGenericEnv({ limits: { maxRecords: 5, defaultLimit: 3 } });
    env.on((url) =>
      url.pathname === '/api/now/table/incident' ? json({ result: [] }) : undefined,
    );
    await env.call('table_query', { table: 'incident', limit: 900 });
    const call = env.requests.find((u) => u.pathname === '/api/now/table/incident');
    expect(call?.searchParams.get('sysparm_limit')).toBe('5');
  });

  it('cuts long text and redacts password fields, also when dot-walked', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_user'
        ? json({
            result: [
              {
                user_name: 'synthetic.user',
                user_password: 'not-a-real-secret',
                'manager.user_password': 'also-not-real',
                notes: 'y'.repeat(5000),
              },
            ],
          })
        : undefined,
    );
    const r = await env.call('table_query', {
      table: 'sys_user',
      displayValue: 'raw',
      fields: ['user_name', 'user_password', 'manager.user_password', 'notes'],
    });
    const rec = (r.data['records'] as Array<Record<string, string>>)[0] as Record<string, string>;
    expect(rec['user_password']).toBe('[REDACTED]');
    expect(rec['manager.user_password']).toBe('[REDACTED]');
    expect(rec['user_name']).toBe('synthetic.user');
    expect(rec['notes']).toMatch(/…\[truncated 1000 chars\]$/);
    expect(r.text).not.toContain('not-a-real-secret');
  });

  it('drops records that do not fit maxResultBytes and points at the next page', async () => {
    await env.close();
    env = await createGenericEnv({ limits: { maxResultBytes: 4096, maxFieldChars: 2000 } });
    env.on((url) =>
      url.pathname === '/api/now/table/incident'
        ? json({ result: incidentRows(6, 1500) }, { 'x-total-count': '6' })
        : undefined,
    );
    const r = await env.call('table_query', { table: 'incident', limit: 6, offset: 10 });
    expect(r.isError).toBe(false);
    expect(r.data['truncated']).toBe(true);
    const count = r.data['count'] as number;
    expect(count).toBeGreaterThan(0);
    expect(count).toBeLessThan(6);
    expect(r.data['nextOffset']).toBe(10 + count);
  });

  it('rejects a script in the query (VALIDATION_ERROR) without calling the instance', async () => {
    const e = await env.error('table_query', {
      table: 'incident',
      query: 'active=javascript:gs.getUser()',
    });
    expect(e['code']).toBe('VALIDATION_ERROR');
    expect(env.requests.some((u) => u.pathname === '/api/now/table/incident')).toBe(false);
  });

  it('answers NOT_FOUND for a table that does not exist', async () => {
    const e = await env.error('table_query', { table: 'u_missing' });
    expect(e['code']).toBe('NOT_FOUND');
  });

  it('fails closed when the password dictionary cannot be read', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_dictionary'
        ? { status: 403, body: { error: { message: 'Insufficient rights', detail: 'ACL' } } }
        : undefined,
    );
    const e = await env.error('table_query', { table: 'incident' });
    expect(e['code']).toBe('SN_FORBIDDEN');
    expect(env.requests.some((u) => u.pathname === '/api/now/table/incident')).toBe(false);
  });

  it('maps an ACL denial on the query itself to SN_FORBIDDEN', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/incident'
        ? { status: 403, body: { error: { message: 'User Not Authorized', detail: 'x' } } }
        : undefined,
    );
    const e = await env.error('table_query', { table: 'incident' });
    expect(e['code']).toBe('SN_FORBIDDEN');
  });
});

describe('table_get', () => {
  beforeEach(async () => {
    env = await createGenericEnv();
  });

  it('gets one record; fullFields lifts the length cut for that field only', async () => {
    env.on((url) =>
      url.pathname === `/api/now/table/incident/${ID}`
        ? json({
            result: {
              number: { value: 'INC0001', display_value: 'INC0001' },
              script: { value: 's'.repeat(6000), display_value: 's'.repeat(6000) },
              description: { value: 'd'.repeat(6000), display_value: 'd'.repeat(6000) },
            },
          })
        : undefined,
    );
    const r = await env.call('table_get', { table: 'incident', sysId: ID, fullFields: ['script'] });
    const rec = r.data['record'] as Record<string, string>;
    expect(r.data).toMatchObject({ table: 'incident', sysId: ID });
    expect(rec['number']).toBe('INC0001');
    expect(rec['script']).toHaveLength(6000);
    expect(rec['description']).toMatch(/…\[truncated 2000 chars\]$/);
  });

  it('redacts password fields', async () => {
    env.on((url) =>
      url.pathname === `/api/now/table/sys_user/${ID}`
        ? json({ result: { user_name: 'synthetic.user', user_password: 'not-a-real-secret' } })
        : undefined,
    );
    const r = await env.call('table_get', { table: 'sys_user', sysId: ID, displayValue: 'raw' });
    expect((r.data['record'] as Record<string, string>)['user_password']).toBe('[REDACTED]');
  });

  it('answers NOT_FOUND for a missing record', async () => {
    env.on((url) =>
      url.pathname === `/api/now/table/incident/${ID}`
        ? { status: 404, body: { error: { message: 'No Record found', detail: 'x' } } }
        : undefined,
    );
    const e = await env.error('table_get', { table: 'incident', sysId: ID });
    expect(e['code']).toBe('NOT_FOUND');
  });

  it('rejects a sys_id that is not 32 hex characters', async () => {
    const r = await env.call('table_get', { table: 'incident', sysId: 'INC0001' });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/sysId/);
  });
});
