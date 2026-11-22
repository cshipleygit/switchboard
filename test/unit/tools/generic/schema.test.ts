import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';

let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv();
});
afterEach(async () => {
  await env.close();
});

function dict(name: string, element: string, extra: Record<string, string> = {}) {
  return {
    name,
    element,
    column_label: element.toUpperCase(),
    internal_type: 'string',
    reference: '',
    max_length: '40',
    mandatory: 'false',
    read_only: 'false',
    display: 'false',
    ...extra,
  };
}

const notPasswordLookup = (u: URL): boolean =>
  u.pathname === '/api/now/table/sys_dictionary' && !queryOf(u).includes('password');

describe('table_schema', () => {
  it('describes fields across the hierarchy; the child overrides the parent', async () => {
    env.on((u) =>
      notPasswordLookup(u)
        ? json(
            {
              result: [
                dict('task', 'number', { display: 'true', mandatory: 'false' }),
                dict('incident', 'number', { mandatory: 'true', display: 'true' }),
                dict('task', 'caller', { internal_type: 'reference', reference: 'sys_user' }),
                dict('incident', 'category', { max_length: '' }),
              ],
            },
            { 'x-total-count': '4' },
          )
        : undefined,
    );
    const r = await env.call('table_schema', { table: 'incident' });
    expect(r.data['hierarchy']).toEqual(['incident', 'task']);
    const fields = r.data['fields'] as Array<Record<string, unknown>>;
    expect(fields.map((f) => f['name'])).toEqual(['caller', 'category', 'number']);
    expect(fields.find((f) => f['name'] === 'number')).toMatchObject({
      definedIn: 'incident',
      mandatory: true,
      display: true,
    });
    expect(fields.find((f) => f['name'] === 'caller')).toMatchObject({
      type: 'reference',
      reference: 'sys_user',
      definedIn: 'task',
      maxLength: 40,
    });
    expect(fields.find((f) => f['name'] === 'category')).not.toHaveProperty('maxLength');
    expect(r.data['truncated']).toBeUndefined();
    const call = env.requests.find(notPasswordLookup);
    expect(queryOf(call as URL)).toBe('nameINincident,task^elementISNOTEMPTY');
  });

  it('reads only the table itself when includeInherited is false, and flags a cut-off read', async () => {
    env.on((u) =>
      notPasswordLookup(u)
        ? json({ result: [dict('incident', 'category')] }, { 'x-total-count': '9' })
        : undefined,
    );
    const r = await env.call('table_schema', { table: 'incident', includeInherited: false });
    const call = env.requests.find(notPasswordLookup);
    expect(queryOf(call as URL)).toBe('nameINincident^elementISNOTEMPTY');
    expect(r.data['truncated']).toBe(true);
  });

  it('answers NOT_FOUND for an unknown table', async () => {
    const e = await env.error('table_schema', { table: 'u_missing' });
    expect(e['code']).toBe('NOT_FOUND');
  });
});

describe('table_find', () => {
  it('finds tables by name or label and shows the parent', async () => {
    env.on((u) =>
      u.pathname === '/api/now/table/sys_db_object' && queryOf(u).includes('LIKE')
        ? json(
            {
              result: [
                { name: 'cmdb_ci_server', label: 'Server', 'super_class.name': 'cmdb_ci_computer' },
                { name: 'cmdb', label: 'Base CMDB', 'super_class.name': '' },
              ],
            },
            { 'x-total-count': '5' },
          )
        : undefined,
    );
    const r = await env.call('table_find', { text: ' server ', limit: 2 });
    expect(r.data).toMatchObject({ count: 2, total: 5 });
    expect(r.data['tables']).toEqual([
      { name: 'cmdb_ci_server', label: 'Server', extends: 'cmdb_ci_computer' },
      { name: 'cmdb', label: 'Base CMDB', extends: null },
    ]);
    const call = env.requests.find((u) => queryOf(u).includes('LIKE'));
    expect(queryOf(call as URL)).toBe('nameLIKEserver^ORlabelLIKEserver^ORDERBYname');
  });

  it('rejects whitespace-only text', async () => {
    const e = await env.error('table_find', { text: '   ' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });

  it('rejects text that would split the query (a caret)', async () => {
    const e = await env.error('table_find', { text: 'a^b' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });
});
