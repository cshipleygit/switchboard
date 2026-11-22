/** Developer artifacts and properties (SPEC §8.11, §8.13; M17). Synthetic data only. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  UPDATE_SET_ID,
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';

const ID = '1'.repeat(32);
const OTHER = '2'.repeat(32);
const TABLES = {
  ...WRITE_TABLES,
  sys_script: 'sys_metadata',
  sys_ui_policy: 'sys_metadata',
  sp_widget: 'sys_metadata',
  sys_ws_operation: 'sys_metadata',
  sys_properties: 'sys_metadata',
  sys_ui_page: 'sys_metadata',
};

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: TABLES,
    tiers: ['elevated'],
    profiles: ['developer'],
    ...options,
  });
  return env;
}

const queryOf = (url: URL): string => url.searchParams.get('sysparm_query') ?? '';
const json = (buf: Buffer | undefined): Record<string, unknown> =>
  JSON.parse(buf?.toString('utf8') ?? '{}') as Record<string, unknown>;

/** Answers a table's list call with `rows`, remembering the query. */
function list(e: WriteEnv, table: string, rows: unknown[], seen: string[] = []): void {
  e.on(({ method, url }) => {
    if (method !== 'GET' || url.pathname !== `/api/now/table/${table}`) return undefined;
    seen.push(queryOf(url));
    return reply({ result: rows });
  });
}

describe('dev_artifact_list', () => {
  it('lists one type without script bodies, filtered by name, scope and active', async () => {
    const e = await start();
    const seen: string[] = [];
    list(e, 'sys_script_include', [{ sys_id: ID, name: 'MyUtil', active: 'true' }], seen);
    const r = await e.call('dev_artifact_list', {
      type: 'script_include',
      text: 'Util',
      scope: 'x_acme_app',
      active: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(1);
    expect(r.data['type']).toBe('script_include');
    expect(seen[0]).toBe('nameLIKEUtil^sys_scope.scope=x_acme_app^active=true^ORDERBYname');
    const sent = e.requests.find((q) => q.url.pathname === '/api/now/table/sys_script_include');
    const fields = sent?.url.searchParams.get('sysparm_fields') ?? '';
    expect(fields).not.toContain('script');
    expect(fields.split(',')).toContain('api_name');
  });

  it('names UI policies by short_description', async () => {
    const e = await start();
    const seen: string[] = [];
    list(e, 'sys_ui_policy', [], seen);
    await e.call('dev_artifact_list', { type: 'ui_policy', text: 'Hide' });
    expect(seen[0]).toBe('short_descriptionLIKEHide^ORDERBYshort_description');
  });

  it('rejects active on a type without that field, a bad scope and a bad query', async () => {
    const e = await start();
    for (const args of [
      { type: 'widget', active: true },
      { type: 'script_include', scope: 'x acme' },
      { type: 'script_include', query: 'active=true^javascript:gs.log(1)' },
    ]) {
      const err = await e.error('dev_artifact_list', args);
      expect(err['code']).toBe('VALIDATION_ERROR');
    }
  });
});

describe('dev_artifact_get', () => {
  it('returns the script in full, found by exact name', async () => {
    const e = await start();
    const long = 'var a = 1;\n'.repeat(1000);
    const seen: string[] = [];
    list(e, 'sys_script_include', [{ sys_id: ID }], seen);
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/sys_script_include/${ID}`
        ? reply({ result: { sys_id: ID, name: 'MyUtil', script: long } })
        : undefined,
    );
    const r = await e.call('dev_artifact_get', { type: 'script_include', id: 'MyUtil' });
    expect(r.isError).toBe(false);
    expect(seen[0]).toBe('name=MyUtil');
    const record = r.data['record'] as Record<string, unknown>;
    expect(record['script']).toBe(long);
    expect(r.data).not.toHaveProperty('truncatedFields');
  });

  it('answers REFERENCE_AMBIGUOUS when two records share the name, NOT_FOUND when none', async () => {
    const e = await start();
    list(e, 'sys_script_include', [
      { sys_id: ID, 'sys_scope.scope': 'global' },
      { sys_id: OTHER, 'sys_scope.scope': 'x_acme_app' },
    ]);
    const ambiguous = await e.error('dev_artifact_get', { type: 'script_include', id: 'Dup' });
    expect(ambiguous['code']).toBe('REFERENCE_AMBIGUOUS');
    expect(ambiguous['candidates']).toHaveLength(2);

    const e2 = await start();
    list(e2, 'sys_script_include', []);
    const missing = await e2.error('dev_artifact_get', { type: 'script_include', id: 'Nope' });
    expect(missing['code']).toBe('NOT_FOUND');
  });

  it('cuts the largest script field when the result would be too large', async () => {
    const e = await start();
    const huge = 'x'.repeat(400_000);
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/sp_widget/${ID}`
        ? reply({ result: { sys_id: ID, name: 'W', script: huge, css: '.a{}' } })
        : undefined,
    );
    const r = await e.call('dev_artifact_get', { type: 'widget', id: ID });
    expect(r.data['truncatedFields']).toEqual(['script']);
    const record = r.data['record'] as Record<string, string>;
    expect(record['script']).toContain('…[truncated');
    expect(record['css']).toBe('.a{}');
  });
});

describe('dev_artifact_create / dev_artifact_update', () => {
  function echo(e: WriteEnv, table: string): void {
    e.on(({ method, url, body }) => {
      if (method === 'POST' && url.pathname === `/api/now/table/${table}`) {
        return reply({ result: { sys_id: ID, name: json(body)['name'] } }, 201);
      }
      if (method === 'PATCH' && url.pathname === `/api/now/table/${table}/${ID}`) {
        return reply({ result: { sys_id: ID, name: 'MyUtil' } });
      }
      if (method === 'GET' && url.pathname === `/api/now/table/${table}/${ID}`) {
        return reply({ result: { sys_id: ID } });
      }
      return undefined;
    });
  }

  it('creates an artifact in the current update set and reports where it landed', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    echo(e, 'sys_script_include');
    const r = await e.call('dev_artifact_create', {
      type: 'script_include',
      fields: { name: 'MyUtil', script: 'var x;', sys_scope: 'global' },
    });
    expect(r.data['error']).toBeUndefined();
    expect(r.isError).toBe(false);
    expect(r.data['sysId']).toBe(ID);
    expect(r.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });
    expect(r.data['updateSetCheck']).toBe('landed');
    expect(r.data).not.toHaveProperty('record');
    const post = e.writes().find((q) => q.method === 'POST');
    expect(json(post?.body)).toEqual({ name: 'MyUtil', script: 'var x;', sys_scope: 'global' });
  });

  it('refuses the Default update set before writing anything', async () => {
    const e = await start();
    e.on(currentUpdateSet(true, 'Default'));
    echo(e, 'sys_script_include');
    const err = await e.error('dev_artifact_create', {
      type: 'script_include',
      fields: { name: 'MyUtil', script: 'var x;' },
    });
    expect(err['code']).toBe('DEFAULT_UPDATE_SET');
    expect(e.writes()).toHaveLength(0);
  });

  it('reports UPDATE_SET_MISMATCH when the change was recorded elsewhere', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work', { landIn: OTHER }));
    echo(e, 'sys_script_include');
    const err = await e.error('dev_artifact_create', {
      type: 'script_include',
      fields: { name: 'MyUtil' },
    });
    expect(err['code']).toBe('UPDATE_SET_MISMATCH');
    expect(err['written']).toBe(true);
    expect(e.writes()).toHaveLength(1);
  });

  it('is refused for a system field, and not offered when the elevated tier is off', async () => {
    const off = await start({ tiers: ['write'] });
    const tools = await off.harness.client.listTools();
    expect(tools.tools.map((t) => t.name)).not.toContain('dev_artifact_create');

    const e = await start();
    e.on(currentUpdateSet(false));
    const forbidden = await e.error('dev_artifact_create', {
      type: 'script_include',
      fields: { name: 'X', sys_class_name: 'sys_script' },
    });
    expect(forbidden['code']).toBe('FIELD_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it('updates by name and changes only the named fields', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    echo(e, 'sys_script_include');
    list(e, 'sys_script_include', [{ sys_id: ID }]);
    const r = await e.call('dev_artifact_update', {
      type: 'script_include',
      id: 'MyUtil',
      fields: { script: 'var y;' },
    });
    expect(r.isError).toBe(false);
    expect(r.data['fieldsChanged']).toEqual(['script']);
    expect(r.data['updateSetCheck']).toBe('landed');
    const patch = e.writes().find((q) => q.method === 'PATCH');
    expect(json(patch?.body)).toEqual({ script: 'var y;' });
  });

  it('answers NOT_FOUND for an unknown sys_id and switches to updateSetId when asked', async () => {
    const e = await start({ tiers: ['elevated', 'write'] });
    e.on(currentUpdateSet(false, 'Synthetic work'));
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/sys_script_include/${ID}`
        ? reply({ error: { message: 'No Record found' } }, 404)
        : undefined,
    );
    const err = await e.error('dev_artifact_update', {
      type: 'script_include',
      id: ID,
      fields: { script: 'x' },
    });
    expect(err['code']).toBe('NOT_FOUND');

    const e2 = await start({ tiers: ['elevated'] });
    e2.on(currentUpdateSet(false, 'Synthetic work'));
    echo(e2, 'sys_script_include');
    const blocked = await e2.error('dev_artifact_create', {
      type: 'script_include',
      fields: { name: 'X' },
      updateSetId: OTHER,
    });
    expect(blocked['code']).toBe('TIER_DISABLED');
    expect(e2.writes()).toHaveLength(0);
  });
});

describe('script_search', () => {
  it('searches script fields, returns line snippets, and notes types hidden by ACL', async () => {
    const e = await start();
    const seen: string[] = [];
    list(
      e,
      'sys_script_include',
      [{ sys_id: ID, name: 'MyUtil', 'sys_scope.scope': 'global', script: 'a\n  GlideAjax x;\nb' }],
      seen,
    );
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === '/api/now/table/sp_widget'
        ? reply({ error: { message: 'denied' } }, 403)
        : undefined,
    );
    list(e, 'sys_ui_page', []);
    const r = await e.call('script_search', {
      text: 'glideajax',
      types: ['script_include', 'widget', 'ui_page'],
    });
    expect(r.isError).toBe(false);
    expect(seen[0]).toBe('scriptLIKEglideajax');
    expect(r.data['hits']).toEqual([
      {
        type: 'script_include',
        sysId: ID,
        name: 'MyUtil',
        scope: 'global',
        matches: [{ field: 'script', line: 2, snippet: 'GlideAjax x;' }],
      },
    ]);
    expect(r.data['skipped']).toEqual([{ type: 'widget', code: 'SN_FORBIDDEN' }]);
    const page = e.requests.find((q) => q.url.pathname === '/api/now/table/sys_ui_page');
    expect(queryOf(page?.url ?? new URL('http://x'))).toBe(
      'htmlLIKEglideajax^ORclient_scriptLIKEglideajax^ORprocessing_scriptLIKEglideajax',
    );
  });

  it('rejects short text, unknown types and a caret in the text', async () => {
    const e = await start();
    // Schema violations are refused by the MCP layer before the handler runs.
    expect((await e.call('script_search', { text: 'ab' })).isError).toBe(true);
    expect(
      (await e.call('script_search', { text: 'abcd', types: ['scripted_rest_api'] })).isError,
    ).toBe(true);
    const err = await e.error('script_search', { text: 'a^b^c' });
    expect(err['code']).toBe('VALIDATION_ERROR');
  });

  it('stops at 50 hits and says so', async () => {
    const e = await start();
    const rows = Array.from({ length: 20 }, (_v, i) => ({
      sys_id: String(i).padStart(32, '0'),
      name: `n${i}`,
      script: 'needle',
    }));
    for (const t of ['sys_script_include', 'sys_script', 'sys_script_client']) list(e, t, rows);
    const r = await e.call('script_search', {
      text: 'needle',
      types: ['script_include', 'business_rule', 'client_script', 'ui_script'],
    });
    expect(r.data['count']).toBe(50);
    expect(r.data['truncated']).toBe(true);
  });
});

describe('property_get', () => {
  it('reads by names, redacts password types and lists missing names', async () => {
    const e = await start();
    const seen: string[] = [];
    list(
      e,
      'sys_properties',
      [
        { sys_id: ID, name: 'x.one', value: '1', type: 'integer' },
        { sys_id: OTHER, name: 'x.secret', value: 'hunter2', type: 'password2' },
      ],
      seen,
    );
    const r = await e.call('property_get', { names: ['x.one', 'x.secret', 'x.gone'] });
    expect(r.isError).toBe(false);
    expect(seen[0]).toBe('nameINx.one,x.secret,x.gone^ORDERBYname');
    const records = r.data['records'] as Array<Record<string, string>>;
    expect(records.map((x) => x['value'])).toEqual(['1', '[redacted]']);
    expect(JSON.stringify(r.data)).not.toContain('hunter2');
    expect(r.data['notFound']).toEqual(['x.gone']);
  });

  it('reads by prefix, and needs exactly one of names and prefix', async () => {
    const e = await start();
    const seen: string[] = [];
    list(e, 'sys_properties', [], seen);
    await e.call('property_get', { prefix: 'glide.ui.' });
    expect(seen[0]).toBe('nameSTARTSWITHglide.ui.^ORDERBYname');
    for (const args of [{}, { names: ['a'], prefix: 'b' }, { names: ['bad name'] }]) {
      const err = await e.error('property_get', args);
      expect(err['code']).toBe('VALIDATION_ERROR');
    }
  });
});

describe('property_set', () => {
  function props(e: WriteEnv, existing: unknown[]): void {
    list(e, 'sys_properties', existing);
    e.on(({ method, url, body }) => {
      if (method === 'POST' && url.pathname === '/api/now/table/sys_properties') {
        return reply({ result: { sys_id: ID, ...json(body) } }, 201);
      }
      if (method === 'PATCH' && url.pathname === `/api/now/table/sys_properties/${ID}`) {
        return reply({ result: { sys_id: ID, ...json(body) } });
      }
      return undefined;
    });
  }

  it('asks for confirmation on every environment, then sets an existing property', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    props(e, [{ sys_id: ID, type: 'boolean' }]);
    const args = { name: 'x.flag', value: 'true' };
    const first = await e.call('property_set', args);
    expect(first.data['status']).toBe('confirmation_required');
    expect(e.writes()).toHaveLength(0);
    const second = await e.call('property_set', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(second.isError).toBe(false);
    expect(second.data['created']).toBe(false);
    expect(second.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });
    expect(json(e.writes()[0]?.body)).toEqual({ value: 'true' });
  });

  it('creates a missing property with its type', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    props(e, []);
    const args = { name: 'x.count', value: '5', type: 'integer', description: 'A count' };
    const first = await e.call('property_set', args);
    const r = await e.call('property_set', { ...args, confirmToken: first.data['confirmToken'] });
    expect(r.data['created']).toBe(true);
    expect(json(e.writes()[0]?.body)).toEqual({
      name: 'x.count',
      value: '5',
      type: 'integer',
      description: 'A count',
    });
  });

  it('refuses password types, a changed type, a bad value and the Default update set', async () => {
    const run = async (
      existing: unknown[],
      args: Record<string, unknown>,
      isDefault = false,
    ): Promise<Record<string, unknown>> => {
      const e = await start();
      e.on(currentUpdateSet(isDefault, 'Synthetic work'));
      props(e, existing);
      const first = await e.call('property_set', args);
      const err = first.isError
        ? (first.data['error'] as Record<string, unknown>)
        : await e.error('property_set', { ...args, confirmToken: first.data['confirmToken'] });
      expect(e.writes()).toHaveLength(0);
      return err;
    };
    expect((await run([], { name: 'x.p', value: 'v', type: 'password2' }))['code']).toBe(
      'FIELD_FORBIDDEN',
    );
    expect(
      (await run([{ sys_id: ID, type: 'password' }], { name: 'x.p', value: 'v' }))['code'],
    ).toBe('FIELD_FORBIDDEN');
    expect(
      (await run([{ sys_id: ID, type: 'string' }], { name: 'x.p', value: 'v', type: 'integer' }))[
        'code'
      ],
    ).toBe('VALIDATION_ERROR');
    expect(
      (await run([{ sys_id: ID, type: 'boolean' }], { name: 'x.p', value: 'yes' }))['code'],
    ).toBe('VALIDATION_ERROR');
    expect((await run([], { name: 'x.p', value: 'v' }, true))['code']).toBe('DEFAULT_UPDATE_SET');
  });
});
