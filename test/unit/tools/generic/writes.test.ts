import { afterEach, describe, expect, it } from 'vitest';
import {
  UPDATE_SET_ID,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';

const ID = '1'.repeat(32);
const OTHER = '2'.repeat(32);

let env: WriteEnv | undefined;

afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  env = await createWriteEnv(options);
  return env;
}

/** Answers a POST to the table with the fields it was sent, plus sys_id and number. */
function echoCreate(e: WriteEnv, table: string, extra: Record<string, unknown> = {}): void {
  e.on(({ method, url, body }) => {
    if (method !== 'POST' || url.pathname !== `/api/now/table/${table}`) return undefined;
    const sent = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    return reply({ result: { sys_id: ID, number: 'REC0001', ...sent, ...extra } }, 201);
  });
}

function echoUpdate(e: WriteEnv, table: string): void {
  e.on(({ method, url, body }) => {
    if (method !== 'PATCH' || url.pathname !== `/api/now/table/${table}/${ID}`) return undefined;
    const sent = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    return reply({ result: { sys_id: ID, ...sent } });
  });
}

function existing(e: WriteEnv, table: string, record: Record<string, unknown>): void {
  e.on(({ method, url }) =>
    method === 'GET' && url.pathname === `/api/now/table/${table}/${ID}`
      ? reply({ result: { sys_id: ID, ...record } })
      : undefined,
  );
}

function answerDelete(e: WriteEnv, table: string): void {
  e.on(({ method, url }) =>
    method === 'DELETE' && url.pathname === `/api/now/table/${table}/${ID}`
      ? { status: 204 }
      : undefined,
  );
}

describe('table_create', () => {
  it('creates a record on a write table and returns the shaped result', async () => {
    const e = await start();
    echoCreate(e, 'incident');
    const r = await e.call('table_create', {
      table: 'incident',
      fields: { short_description: 'Printer jam', urgency: 2, active: true, close_notes: null },
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      instance: 'dev',
      environment: 'development',
      table: 'incident',
      sysId: ID,
      tier: 'write',
      record: { sys_id: ID, number: 'REC0001', short_description: 'Printer jam' },
    });
    expect(r.data).not.toHaveProperty('updateSet');
    const [post] = e.writes();
    expect(post?.method).toBe('POST');
    expect(JSON.parse(post?.body.toString('utf8') ?? '')).toEqual({
      short_description: 'Printer jam',
      urgency: 2,
      active: true,
      close_notes: null,
    });
    expect(post?.headers['content-type']).toBe('application/json');
    expect(post?.url.searchParams.get('sysparm_fields')).toBe(
      'sys_id,number,short_description,urgency,active,close_notes',
    );
    expect(post?.url.searchParams.get('sysparm_display_value')).toBe('all');
    // No update-set lookup for a non-metadata table.
    expect(e.requests.some((q) => q.url.pathname.includes('sys_user_preference'))).toBe(false);
  });

  it('is not registered when no write-capable tier is on', async () => {
    const e = await start({ tiers: [] });
    const names = (await e.harness.client.listTools()).tools.map((t) => t.name);
    expect(
      names.filter((n) => /^(table|attachment)_(create|update|delete|upload)$/.test(n)),
    ).toEqual([]);
  });

  it('refuses when the write tier is off, before any write', async () => {
    const e = await start({ tiers: ['cmdb_write'] });
    const err = await e.error('table_create', {
      table: 'incident',
      fields: { short_description: 'x' },
    });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it.each([
    ['cmdb_ci_server', 'cmdb_write'],
    ['cmdb_rel_ci', 'cmdb_write'],
    ['u_plain', 'write'],
    ['u_child', 'write'],
  ])('classifies %s as %s', async (table, tier) => {
    const e = await start({ tiers: [tier] });
    echoCreate(e, table);
    const r = await e.call('table_create', { table, fields: { name: 'x' } });
    expect(r.isError).toBe(false);
    expect(r.data['tier']).toBe(tier);
  });

  it('needs cmdb_write for the cmdb hierarchy, not write', async () => {
    const e = await start({ tiers: ['write'] });
    const err = await e.error('table_create', { table: 'cmdb_ci_server', fields: { name: 'x' } });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(err['message']).toContain('cmdb_write');
    expect(e.writes()).toHaveLength(0);
  });

  it.each(['sys_script_include', 'u_script_child', 'sys_ui_view'])(
    'needs elevated for %s (elevated set, its extensions, sys_metadata)',
    async (table) => {
      const e = await start({ tiers: ['write', 'cmdb_write'] });
      const err = await e.error('table_create', { table, fields: { name: 'x' } });
      expect(err['code']).toBe('TIER_DISABLED');
      expect(err['message']).toContain('elevated');
      expect(e.writes()).toHaveLength(0);
    },
  );

  it('fails closed to elevated when the table is not in sys_db_object', async () => {
    const e = await start({ tiers: ['write'] });
    const err = await e.error('table_create', { table: 'u_unknown', fields: { name: 'x' } });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(err['message']).toContain('elevated');
  });

  it('fails closed to elevated when the hierarchy cannot be read', async () => {
    const e = await start({ tiers: ['write'] });
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_db_object' ? reply({ error: {} }, 403) : undefined,
    );
    const err = await e.error('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it.each([
    'sys_user_has_password',
    'sys_certificate',
    'u_cred_child',
    'x_app_credentials',
    'syslog_transaction',
  ])('never writes the denylisted table %s, whatever the tiers', async (table) => {
    const e = await start({ tiers: ['write', 'cmdb_write', 'elevated', 'atf'] });
    const err = await e.error('table_create', { table, fields: { name: 'x' } });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(err['message']).toContain('never be written');
    expect(e.writes()).toHaveLength(0);
  });

  it('needs atf and elevated for ATF tables', async () => {
    const atfOnly = await start({ tiers: ['atf'] });
    const err = await atfOnly.error('table_create', {
      table: 'sys_atf_test',
      fields: { name: 'x' },
    });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(err['message']).toContain('elevated');
    await atfOnly.close();

    const e = await start({ tiers: ['atf', 'elevated'] });
    e.on(currentUpdateSet(false));
    echoCreate(e, 'sys_atf_test');
    const r = await e.call('table_create', { table: 'sys_atf_test', fields: { name: 'x' } });
    expect(r.isError).toBe(false);
    expect(r.data['tier']).toBe('atf+elevated');
  });

  it('classifies sys_variable_value by its document', async () => {
    const e = await start({ tiers: ['atf', 'elevated'] });
    echoCreate(e, 'sys_variable_value');
    const atf = await e.call('table_create', {
      table: 'sys_variable_value',
      fields: { document: 'sys_atf_step', value: 'x' },
    });
    expect(atf.data['tier']).toBe('atf+elevated');
    const other = await e.call('table_create', {
      table: 'sys_variable_value',
      fields: { document: 'wf_activity', value: 'x' },
    });
    expect(other.data['tier']).toBe('elevated');
  });

  it('refuses password fields, own and inherited, and never sends them', async () => {
    const e = await start({ passwords: { sys_user: ['user_password'], task: ['u_secret'] } });
    const own = await e.error('table_create', {
      table: 'sys_user',
      fields: { user_name: 'x', user_password: 'not-sent' },
    });
    expect(own).toMatchObject({ code: 'FIELD_FORBIDDEN' });
    expect(own['message']).toContain('fields.user_password');
    const inherited = await e.error('table_create', {
      table: 'incident',
      fields: { u_secret: 'not-sent' },
    });
    expect(inherited['code']).toBe('FIELD_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it('fails closed when the password fields cannot be read', async () => {
    const e = await start();
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_dictionary' ? reply({ error: {} }, 403) : undefined,
    );
    const err = await e.error('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(err['code']).toBe('SN_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it('redacts password fields in the returned record', async () => {
    const e = await start();
    echoCreate(e, 'sys_user', { user_password: 'returned-secret' });
    const r = await e.call('table_create', { table: 'sys_user', fields: { user_name: 'x' } });
    expect((r.data['record'] as Record<string, unknown>)['user_password']).toBe('[REDACTED]');
    expect(JSON.stringify(r.data)).not.toContain('returned-secret');
  });

  it.each([
    [{ sys_id: ID }, 'FIELD_FORBIDDEN'],
    [{ sys_class_name: 'problem' }, 'FIELD_FORBIDDEN'],
    [{ sys_scope: 'global' }, 'FIELD_FORBIDDEN'],
    [{}, 'VALIDATION_ERROR'],
    [{ 'caller_id.name': 'x' }, 'VALIDATION_ERROR'],
    [{ Bad: 'x' }, 'VALIDATION_ERROR'],
    [{ description: 'x'.repeat(10_001) }, 'VALIDATION_ERROR'],
  ])('rejects the field map %o with %s, without contacting the instance', async (fields, code) => {
    const e = await start();
    const err = await e.error('table_create', { table: 'incident', fields });
    expect(err['code']).toBe(code);
    expect(e.requests).toHaveLength(0);
  });

  it('allows long values in script fields', async () => {
    const e = await start({ tiers: ['write'] });
    echoCreate(e, 'u_plain');
    const r = await e.call('table_create', {
      table: 'u_plain',
      fields: { u_script: 'x'.repeat(50_000) },
    });
    expect(r.isError).toBe(false);
  });

  it('reports a dropped POST as TIMEOUT_UNKNOWN_OUTCOME and does not retry it', async () => {
    const e = await start({
      setup: (pool) => {
        pool
          .intercept({ path: (p) => p.startsWith('/api/now/table/incident?'), method: 'POST' })
          .replyWithError(new Error('synthetic socket hang up'));
      },
    });
    const err = await e.error('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(err['code']).toBe('TIMEOUT_UNKNOWN_OUTCOME');
    expect(e.writes()).toHaveLength(0); // the failed POST never reached the catch-all
  });

  it('asks for confirmation on production, then writes once with the token', async () => {
    const e = await start({
      environment: 'production',
      tiers: ['write'],
      productionAllowTiers: ['write'],
    });
    echoCreate(e, 'incident');
    const args = { table: 'incident', fields: { short_description: 'Printer jam' } };
    const first = await e.call('table_create', args);
    expect(first.isError).toBe(false);
    expect(first.data['status']).toBe('confirmation_required');
    expect(String(first.data['summary'])).toContain('short_description → "Printer jam"');
    expect(String(first.data['summary'])).toContain('PRODUCTION');
    expect(e.writes()).toHaveLength(0);

    const token = first.data['confirmToken'] as string;
    const second = await e.call('table_create', { ...args, confirmToken: token });
    expect(second.data['sysId']).toBe(ID);
    expect(e.writes()).toHaveLength(1);

    const replay = await e.error('table_create', { ...args, confirmToken: token });
    expect(replay['code']).toBe('CONFIRMATION_INVALID');
    expect(e.writes()).toHaveLength(1);
  });

  it('blocks production tiers not in production.allowTiers', async () => {
    const e = await start({
      environment: 'production',
      tiers: ['write', 'cmdb_write'],
      productionAllowTiers: ['write'],
    });
    const err = await e.error('table_create', { table: 'cmdb_ci_server', fields: { name: 'x' } });
    expect(err['code']).toBe('PRODUCTION_BLOCKED');
    expect(e.writes()).toHaveLength(0);
  });
});

describe('unexpected responses', () => {
  it('reports SN_UNAVAILABLE for a write result without a record or a sys_id', async () => {
    const e = await start();
    let body: unknown = {};
    e.on(({ method }) => (method === 'POST' ? reply(body, 201) : undefined));
    const empty = await e.error('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(empty['code']).toBe('SN_UNAVAILABLE');
    body = { result: { name: 'x' } };
    const noId = await e.error('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(noId['code']).toBe('SN_UNAVAILABLE');
    body = { result: { sys_id: { value: ID, display_value: 'Shown' } } };
    const pair = await e.call('table_create', { table: 'incident', fields: { name: 'x' } });
    expect(pair.data['sysId']).toBe(ID);
  });

  it('reports SN_UNAVAILABLE when the record read has no record', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/incident/${ID}`
        ? reply({ result: null })
        : undefined,
    );
    const err = await e.error('table_delete', { table: 'incident', sysId: ID });
    expect(err['code']).toBe('SN_UNAVAILABLE');
  });
});

describe('update-set hook for sys_metadata targets (stub until M16)', () => {
  it('writes when the current update set is not a Default set, and reports it', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Synthetic work'));
    echoCreate(e, 'sys_script_include');
    const r = await e.call('table_create', {
      table: 'sys_script_include',
      fields: { name: 'X', script: 'var x;' },
    });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });
    const pref = e.requests.find((q) => q.url.pathname === '/api/now/table/sys_user_preference');
    expect(pref?.url.searchParams.get('sysparm_query')).toBe(
      'user=javascript:gs.getUserID()^name=sys_update_set',
    );
  });

  it('refuses on a Default set', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(true, 'Default'));
    const err = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(err['code']).toBe('DEFAULT_UPDATE_SET');
    expect(String(err['hint'])).toContain('update_set_set_current');
    expect(e.writes()).toHaveLength(0);
  });

  it('refuses when no update set is chosen, when it is ambiguous or gone', async () => {
    const e = await start({ tiers: ['elevated'] });
    let prefs: unknown[] = [];
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference' ? reply({ result: prefs }) : undefined,
    );
    e.on(({ url }) =>
      url.pathname.startsWith('/api/now/table/sys_update_set/') ? reply({}, 404) : undefined,
    );
    const none = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(none['code']).toBe('DEFAULT_UPDATE_SET');
    prefs = [{ value: UPDATE_SET_ID }, { value: 'b'.repeat(32) }];
    const two = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(two['code']).toBe('DEFAULT_UPDATE_SET');
    prefs = [{ value: 'not-a-sys-id' }];
    const odd = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(odd['code']).toBe('DEFAULT_UPDATE_SET');
    prefs = [{ value: UPDATE_SET_ID }];
    const gone = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(gone['code']).toBe('DEFAULT_UPDATE_SET');
    expect(e.writes()).toHaveLength(0);
  });

  it('passes the error through when the preference cannot be read', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference' ? reply({ error: {} }, 403) : undefined,
    );
    const err = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(err['code']).toBe('SN_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it('lets the write through with requireNonDefault off', async () => {
    const e = await start({ tiers: ['elevated'], requireNonDefault: false });
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference' ? reply({ result: [] }) : undefined,
    );
    echoCreate(e, 'sys_ui_view');
    const r = await e.call('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(r.data['updateSet']).toEqual({ sysId: null, name: null });

    e.on(currentUpdateSet(true, 'Default'));
    const onDefault = await e.call('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(onDefault.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Default' });
  });

  it('applies to updates and deletes too', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(true, 'Default'));
    existing(e, 'sys_ui_view', { name: 'v' });
    const upd = await e.error('table_update', {
      table: 'sys_ui_view',
      sysId: ID,
      fields: { title: 'x' },
    });
    expect(upd['code']).toBe('DEFAULT_UPDATE_SET');
    const del = await e.error('table_delete', { table: 'sys_ui_view', sysId: ID });
    expect(del['code']).toBe('DEFAULT_UPDATE_SET');
    expect(e.writes()).toHaveLength(0);
  });
});

describe('table_update', () => {
  it('patches the named fields only', async () => {
    const e = await start();
    echoUpdate(e, 'incident');
    const r = await e.call('table_update', {
      table: 'incident',
      sysId: ID,
      fields: { state: '2', work_notes: 'Looking' },
    });
    expect(r.data).toMatchObject({ table: 'incident', sysId: ID, tier: 'write' });
    const [patch] = e.writes();
    expect(patch?.method).toBe('PATCH');
    expect(patch?.url.pathname).toBe(`/api/now/table/incident/${ID}`);
    expect(JSON.parse(patch?.body.toString('utf8') ?? '')).toEqual({
      state: '2',
      work_notes: 'Looking',
    });
  });

  it('maps a 404 to NOT_FOUND', async () => {
    const e = await start();
    e.on(({ method }) =>
      method === 'PATCH' ? reply({ error: { message: 'No Record found' } }, 404) : undefined,
    );
    const err = await e.error('table_update', {
      table: 'incident',
      sysId: ID,
      fields: { state: '2' },
    });
    expect(err['code']).toBe('NOT_FOUND');
  });

  it('refuses sys_class_name and password fields', async () => {
    const e = await start();
    const cls = await e.error('table_update', {
      table: 'incident',
      sysId: ID,
      fields: { sys_class_name: 'problem' },
    });
    expect(cls['code']).toBe('FIELD_FORBIDDEN');
    const pw = await e.error('table_update', {
      table: 'sys_user',
      sysId: ID,
      fields: { user_password: 'not-sent' },
    });
    expect(pw['code']).toBe('FIELD_FORBIDDEN');
    expect(e.writes()).toHaveLength(0);
  });

  it('keeps sys_variable_value at elevated when the document changes', async () => {
    const e = await start({ tiers: ['atf', 'elevated'] });
    existing(e, 'sys_variable_value', { document: 'sys_atf_step' });
    echoUpdate(e, 'sys_variable_value');
    const same = await e.call('table_update', {
      table: 'sys_variable_value',
      sysId: ID,
      fields: { value: 'y' },
    });
    expect(same.data['tier']).toBe('atf+elevated');
    const moved = await e.call('table_update', {
      table: 'sys_variable_value',
      sysId: ID,
      fields: { document: 'wf_activity' },
    });
    expect(moved.data['tier']).toBe('elevated');

    const atfOnly = await createWriteEnv({ tiers: ['atf'] });
    existing(atfOnly, 'sys_variable_value', { document: 'wf_activity' });
    const err = await atfOnly.error('table_update', {
      table: 'sys_variable_value',
      sysId: ID,
      fields: { value: 'y' },
    });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(atfOnly.writes()).toHaveLength(0);
    await atfOnly.close();
  });
});

describe('table_delete', () => {
  it('always asks first (token path), naming the record, then deletes once', async () => {
    const e = await start();
    existing(e, 'incident', { number: 'INC0000001' });
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/incident/${OTHER}`
        ? reply({ result: { sys_id: OTHER } })
        : undefined,
    );
    answerDelete(e, 'incident');
    const first = await e.call('table_delete', { table: 'incident', sysId: ID });
    expect(first.data['status']).toBe('confirmation_required');
    const summary = String(first.data['summary']);
    expect(summary).toContain('Delete a record');
    expect(summary).toContain(`incident INC0000001 (${ID})`);
    expect(summary).toContain('cannot be undone');
    expect(e.writes()).toHaveLength(0);

    const token = first.data['confirmToken'] as string;
    const tampered = await e.error('table_delete', {
      table: 'incident',
      sysId: OTHER,
      confirmToken: token,
    });
    expect(tampered['code']).toBe('CONFIRMATION_INVALID');

    const done = await e.call('table_delete', {
      table: 'incident',
      sysId: ID,
      confirmToken: token,
    });
    expect(done.data).toMatchObject({ deleted: true, table: 'incident', sysId: ID, tier: 'write' });
    expect(e.writes().map((w) => `${w.method} ${w.url.pathname}`)).toEqual([
      `DELETE /api/now/table/incident/${ID}`,
    ]);
  });

  it('never puts a password field into the summary', async () => {
    const e = await start({ passwords: { u_plain: ['name'] } });
    existing(e, 'u_plain', { name: 'hidden-value' });
    const first = await e.call('table_delete', { table: 'u_plain', sysId: ID });
    expect(String(first.data['summary'])).not.toContain('hidden-value');
  });

  it.each([
    [{ action: 'accept', content: { confirm: true } }, true],
    [{ action: 'decline' }, false],
  ])('uses elicitation when the client supports it (%o)', async (answer, deletes) => {
    const e = await start({ elicit: () => Promise.resolve(answer) });
    existing(e, 'incident', { number: 'INC0000001' });
    answerDelete(e, 'incident');
    const r = await e.call('table_delete', { table: 'incident', sysId: ID });
    expect(r.isError).toBe(false);
    if (deletes) {
      expect(r.data['deleted']).toBe(true);
      expect(e.writes()).toHaveLength(1);
    } else {
      expect(r.data['status']).toBe('declined');
      expect(e.writes()).toHaveLength(0);
    }
  });

  it('reports NOT_FOUND before asking', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'GET' && url.pathname === `/api/now/table/incident/${ID}`
        ? reply({ error: { message: 'No Record found' } }, 404)
        : undefined,
    );
    const err = await e.error('table_delete', { table: 'incident', sysId: ID });
    expect(err['code']).toBe('NOT_FOUND');
    expect(e.writes()).toHaveLength(0);
  });

  it('checks the tier before reading the record', async () => {
    const e = await start({ tiers: ['write'] });
    const err = await e.error('table_delete', { table: 'cmdb_ci_server', sysId: ID });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.requests.some((q) => q.url.pathname.startsWith('/api/now/table/cmdb_ci_server'))).toBe(
      false,
    );
  });

  it('refuses denylisted tables', async () => {
    const e = await start({ tiers: ['write', 'elevated'] });
    const err = await e.error('table_delete', { table: 'sys_dictionary', sysId: ID });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it('classifies sys_variable_value rows by their document', async () => {
    const e = await start({ tiers: ['atf', 'elevated'] });
    existing(e, 'sys_variable_value', { document: 'sys_atf_step' });
    const r = await e.call('table_delete', { table: 'sys_variable_value', sysId: ID });
    expect(r.data['status']).toBe('confirmation_required');
    const err = await (async () => {
      const atfOnly = await createWriteEnv({ tiers: ['atf'] });
      existing(atfOnly, 'sys_variable_value', { document: 'sys_atf_step' });
      const out = await atfOnly.error('table_delete', { table: 'sys_variable_value', sysId: ID });
      await atfOnly.close();
      return out;
    })();
    expect(err['code']).toBe('TIER_DISABLED');
  });

  it('carries destructiveHint and the confirmation note', async () => {
    const e = await start();
    const tools = (await e.harness.client.listTools()).tools;
    const del = tools.find((t) => t.name === 'table_delete');
    expect(del?.annotations?.destructiveHint).toBe(true);
    expect(del?.description).toContain('confirmToken');
    const create = tools.find((t) => t.name === 'table_create');
    expect(create?.annotations?.readOnlyHint).toBe(false);
    expect(create?.annotations?.destructiveHint).toBe(false);
  });
});
