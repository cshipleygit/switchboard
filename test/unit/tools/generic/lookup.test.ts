import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';

const ID = 'b'.repeat(32);
let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv();
});
afterEach(async () => {
  await env.close();
});

function choiceHandler(byTable: Record<string, Array<[string, string]>>) {
  return (u: URL) => {
    if (u.pathname !== '/api/now/table/sys_choice') return undefined;
    const table = /name=([a-z_]+)\^/.exec(queryOf(u))?.[1] ?? '';
    return json({ result: (byTable[table] ?? []).map(([label, value]) => ({ label, value })) });
  };
}

describe('choice_list', () => {
  it('lists the choices and de-duplicates by value', async () => {
    env.on(
      choiceHandler({
        incident: [
          ['New', '1'],
          ['In Progress', '2'],
          ['New', '1'],
        ],
      }),
    );
    const r = await env.call('choice_list', { table: 'incident', field: 'state' });
    expect(r.data).toMatchObject({ table: 'incident', field: 'state', count: 2 });
    expect(r.data['choices']).toEqual([
      { label: 'New', value: '1' },
      { label: 'In Progress', value: '2' },
    ]);
    expect(r.data['note']).toBeUndefined();
  });

  it('falls back to a parent table that defines the choices (incident to task)', async () => {
    env.on(choiceHandler({ task: [['1 - Critical', '1']] }));
    const r = await env.call('choice_list', { table: 'incident', field: 'priority' });
    expect(r.data['choices']).toEqual([{ label: '1 - Critical', value: '1' }]);
    const tables = env.requests
      .filter((u) => u.pathname === '/api/now/table/sys_choice')
      .map((u) => /name=([a-z_]+)\^/.exec(queryOf(u))?.[1]);
    expect(tables).toEqual(['incident', 'task']);
  });

  it('says so when a field has no choices, and caches the answer', async () => {
    env.on(choiceHandler({}));
    const first = await env.call('choice_list', { table: 'incident', field: 'short_description' });
    expect(first.data['count']).toBe(0);
    expect(first.data['note']).toMatch(/No active choices/);
    const before = env.requests.length;
    await env.call('choice_list', { table: 'incident', field: 'short_description' });
    expect(env.requests.length).toBe(before);
  });

  it('answers NOT_FOUND for an unknown table', async () => {
    const e = await env.error('choice_list', { table: 'u_missing', field: 'state' });
    expect(e['code']).toBe('NOT_FOUND');
  });
});

function lookupDictionary(rows: Array<Record<string, string>>) {
  return (u: URL) =>
    u.pathname === '/api/now/table/sys_dictionary' && queryOf(u).includes('display=true')
      ? json({ result: rows })
      : undefined;
}

describe('record_lookup', () => {
  it('resolves a record number on the number field', async () => {
    env.on(
      lookupDictionary([
        { name: 'task', element: 'number', display: 'true' },
        { name: 'incident', element: 'number', display: 'true' },
      ]),
    );
    env.on((u) =>
      u.pathname === '/api/now/table/incident'
        ? json({ result: [{ sys_id: ID, number: 'INC0010001' }] })
        : undefined,
    );
    const r = await env.call('record_lookup', { table: 'incident', value: 'inc0010001' });
    expect(r.data).toMatchObject({
      table: 'incident',
      sysId: ID,
      matchedOn: 'number',
      display: 'INC0010001',
    });
    const call = env.requests.find((u) => u.pathname === '/api/now/table/incident');
    expect(queryOf(call as URL)).toBe('number=INC0010001');
  });

  it('resolves a display value on the dictionary display field', async () => {
    env.on(lookupDictionary([{ name: 'sys_user', element: 'name', display: 'true' }]));
    env.on((u) =>
      u.pathname === '/api/now/table/sys_user'
        ? json({ result: [{ sys_id: ID, name: 'Synthetic Person' }] })
        : undefined,
    );
    const r = await env.call('record_lookup', { table: 'sys_user', value: 'Synthetic Person' });
    expect(r.data).toMatchObject({ sysId: ID, matchedOn: 'name' });
  });

  it('falls back to a name field when the dictionary marks no display field', async () => {
    env.on(lookupDictionary([{ name: 'sys_user', element: 'name', display: 'false' }]));
    env.on((u) =>
      u.pathname === '/api/now/table/sys_user'
        ? json({ result: [{ sys_id: ID, name: 'Synthetic Person' }] })
        : undefined,
    );
    const r = await env.call('record_lookup', { table: 'sys_user', value: 'Synthetic Person' });
    expect(r.data['matchedOn']).toBe('name');
  });

  it('returns REFERENCE_AMBIGUOUS with candidates, REFERENCE_NOT_FOUND for none', async () => {
    env.on(lookupDictionary([{ name: 'sys_user', element: 'name', display: 'true' }]));
    env.on((u) =>
      u.pathname === '/api/now/table/sys_user'
        ? json({
            result: queryOf(u).includes('Twin')
              ? [
                  { sys_id: ID, name: 'Twin' },
                  { sys_id: 'c'.repeat(32), name: 'Twin' },
                ]
              : [],
          })
        : undefined,
    );
    const ambiguous = await env.error('record_lookup', { table: 'sys_user', value: 'Twin' });
    expect(ambiguous['code']).toBe('REFERENCE_AMBIGUOUS');
    expect(ambiguous['candidates']).toHaveLength(2);
    const none = await env.error('record_lookup', { table: 'sys_user', value: 'Nobody' });
    expect(none['code']).toBe('REFERENCE_NOT_FOUND');
  });

  it('does not query a number field the table lacks (ServiceNow would ignore it)', async () => {
    env.on(lookupDictionary([{ name: 'u_plain', element: 'u_name', display: 'true' }]));
    env.on((u) =>
      u.pathname === '/api/now/table/u_plain'
        ? json({ result: [{ sys_id: ID, u_name: 'INC0010001' }] })
        : undefined,
    );
    const r = await env.call('record_lookup', { table: 'u_plain', value: 'INC0010001' });
    expect(r.data['matchedOn']).toBe('u_name');
  });

  it('fails clearly when the table has neither a number nor a display field', async () => {
    env.on(lookupDictionary([]));
    const e = await env.error('record_lookup', { table: 'u_plain', value: 'x' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('checks a sys_id exists and echoes it; NOT_FOUND when it does not', async () => {
    env.on((u) =>
      u.pathname === `/api/now/table/incident/${ID}` ? json({ result: { sys_id: ID } }) : undefined,
    );
    const ok = await env.call('record_lookup', { table: 'incident', value: ID });
    expect(ok.data).toMatchObject({ sysId: ID, matchedOn: 'sys_id' });
    const missing = 'd'.repeat(32);
    env.on((u) =>
      u.pathname === `/api/now/table/incident/${missing}`
        ? { status: 404, body: { error: { message: 'No Record found' } } }
        : undefined,
    );
    const e = await env.error('record_lookup', { table: 'incident', value: missing });
    expect(e['code']).toBe('NOT_FOUND');
  });
});
