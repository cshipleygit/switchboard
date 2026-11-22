/** Update-set discipline on generic writes to `sys_metadata` tables (SPEC §8.13, M16). */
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
const PREF_ROW = 'f'.repeat(32);

let env: WriteEnv | undefined;

afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  await env?.close();
  env = await createWriteEnv(options);
  return env;
}

function echoCreate(e: WriteEnv, table: string): void {
  e.on(({ method, url, body }) => {
    if (method !== 'POST' || url.pathname !== `/api/now/table/${table}`) return undefined;
    const sent = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
    return reply({ result: { sys_id: ID, ...sent } }, 201);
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

/** Accepts preference writes (update_set_set_current logic). */
function acceptPreferences(e: WriteEnv): void {
  e.on(({ method, url }) =>
    method !== 'GET' && url.pathname.startsWith('/api/now/table/sys_user_preference')
      ? reply({ result: { sys_id: PREF_ROW } }, method === 'POST' ? 201 : 200)
      : undefined,
  );
}

const pref = (value: string): unknown => ({ name: 'sys_update_set', value });
const json = (buf: Buffer | undefined): unknown => JSON.parse(buf?.toString('utf8') ?? '{}');

describe('reading the current update set', () => {
  it('writes when the current set is not a Default set, and reports where it landed', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Synthetic work'));
    echoCreate(e, 'sys_script_include');
    const r = await e.call('table_create', {
      table: 'sys_script_include',
      fields: { name: 'X', script: 'var x;' },
    });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });
    expect(r.data['updateSetCheck']).toBe('landed');
    expect(r.data['action']).toBe('INSERT_OR_UPDATE');
    expect(r.data).not.toHaveProperty('updateSetSwitched');
    const prefs = e.requests.find((q) => q.url.pathname === '/api/now/table/sys_user_preference');
    expect(prefs?.url.searchParams.get('sysparm_query')).toBe(
      'user=javascript:gs.getUserID()^name=sys_update_set^ORnameSTARTSWITHupdateSetForScope',
    );
    const xml = e.requests.find((q) => q.url.pathname === '/api/now/table/sys_update_xml');
    expect(xml?.url.searchParams.get('sysparm_query')).toBe(
      `nameENDSWITH_${ID}^ORDERBYDESCsys_recorded_at`,
    );
    // Without updateSetId nothing but the record itself is written.
    expect(e.writes().map((w) => w.url.pathname)).toEqual(['/api/now/table/sys_script_include']);
  });

  it('refuses on a Default set', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(true, 'Default'));
    const err = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(err['code']).toBe('DEFAULT_UPDATE_SET');
    expect(String(err['hint'])).toContain('update_set_set_current');
    expect(e.writes()).toHaveLength(0);
  });

  it('refuses when no set is chosen, when it is ambiguous or gone', async () => {
    const e = await start({ tiers: ['elevated'] });
    let prefs: unknown[] = [];
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference' ? reply({ result: prefs }) : undefined,
    );
    e.on(({ url }) =>
      url.pathname.startsWith('/api/now/table/sys_update_set/') ? reply({}, 404) : undefined,
    );
    const create = (): Promise<Record<string, unknown>> =>
      e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });

    expect((await create())['code']).toBe('DEFAULT_UPDATE_SET');
    // A per-scope row alone does not make a set current.
    prefs = [{ name: 'updateSetForScopeglobal', value: UPDATE_SET_ID }];
    expect((await create())['code']).toBe('DEFAULT_UPDATE_SET');
    prefs = [pref(UPDATE_SET_ID), pref('b'.repeat(32))];
    const two = await create();
    expect(two['code']).toBe('DEFAULT_UPDATE_SET');
    expect(String(two['message'])).toContain('could not be determined');
    prefs = [pref('not-a-sys-id')];
    expect((await create())['code']).toBe('DEFAULT_UPDATE_SET');
    prefs = [pref(UPDATE_SET_ID)];
    const gone = await create();
    expect(gone['code']).toBe('DEFAULT_UPDATE_SET');
    expect(String(gone['message'])).toContain('no longer exists');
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

  it('lets the write through with requireNonDefault off and reports where it went', async () => {
    const e = await start({ tiers: ['elevated'], requireNonDefault: false });
    e.on(({ url }) => {
      if (url.pathname === '/api/now/table/sys_user_preference') return reply({ result: [] });
      if (url.pathname === '/api/now/table/sys_update_xml') {
        return reply({
          result: [{ update_set: OTHER, 'update_set.name': 'Default', action: 'INSERT_OR_UPDATE' }],
        });
      }
      return undefined;
    });
    echoCreate(e, 'sys_ui_view');
    const r = await e.call('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({ sysId: OTHER, name: 'Default' });
    expect(r.data['updateSetCheck']).toBe('landed');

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

  it('skips non-metadata tables entirely', async () => {
    const e = await start();
    echoCreate(e, 'incident');
    const r = await e.call('table_create', {
      table: 'incident',
      fields: { short_description: 'x' },
    });
    expect(r.isError).toBe(false);
    expect(r.data).not.toHaveProperty('updateSet');
    expect(e.requests.some((q) => q.url.pathname.includes('sys_update'))).toBe(false);
  });
});

describe('checking where the change landed', () => {
  it('reports UPDATE_SET_MISMATCH when it landed elsewhere (the write stands)', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Synthetic work', { landIn: OTHER }));
    echoUpdate(e, 'sys_ui_view');
    const err = await e.error('table_update', {
      table: 'sys_ui_view',
      sysId: ID,
      fields: { title: 'x' },
    });
    expect(err).toMatchObject({
      code: 'UPDATE_SET_MISMATCH',
      written: true,
      table: 'sys_ui_view',
      sysId: ID,
      updateSet: { sysId: OTHER, name: 'Elsewhere' },
      expectedUpdateSet: { sysId: UPDATE_SET_ID, name: 'Synthetic work' },
    });
    expect(String(err['hint'])).toContain('The write stands');
    expect(e.writes().map((w) => w.method)).toEqual(['PATCH']);
  });

  it('says not_recorded with no sys_update_xml row, unverified when it cannot be read', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Synthetic work', { landIn: null }));
    existing(e, 'sys_ui_view', { name: 'v' });
    answerDelete(e, 'sys_ui_view');
    const first = await e.call('table_delete', { table: 'sys_ui_view', sysId: ID });
    expect(first.data['status']).toBe('confirmation_required');
    const r = await e.call('table_delete', {
      table: 'sys_ui_view',
      sysId: ID,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError).toBe(false);
    expect(r.data['updateSetCheck']).toBe('not_recorded');
    expect(r.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });

    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_update_xml' ? reply({ error: {} }, 403) : undefined,
    );
    echoUpdate(e, 'sys_ui_view');
    const u = await e.call('table_update', {
      table: 'sys_ui_view',
      sysId: ID,
      fields: { title: 't' },
    });
    expect(u.isError).toBe(false);
    expect(u.data['updateSetCheck']).toBe('unverified');
  });
});

describe('updateSetId', () => {
  it('needs the write tier to switch sets', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Synthetic work'));
    const err = await e.error('table_create', {
      table: 'sys_ui_view',
      fields: { name: 'x' },
      updateSetId: OTHER,
    });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it('makes the set current first and reports the switch', async () => {
    const e = await start({ tiers: ['elevated', 'write'] });
    e.on(currentUpdateSet(false, 'Synthetic work', { landIn: OTHER }));
    acceptPreferences(e);
    echoCreate(e, 'sys_ui_view');
    const r = await e.call('table_create', {
      table: 'sys_ui_view',
      fields: { name: 'x' },
      updateSetId: OTHER,
    });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({ sysId: OTHER, name: 'Elsewhere' });
    expect(r.data['updateSetSwitched']).toEqual({
      madeCurrent: { sysId: OTHER, name: `Set ${OTHER.slice(0, 4)}` },
      previous: { sysId: UPDATE_SET_ID, name: 'Synthetic work' },
    });
    const writes = e.writes();
    // The existing sys_update_set row is patched, the per-scope row created, then the record.
    expect(writes.map((w) => `${w.method} ${w.url.pathname}`)).toEqual([
      `PATCH /api/now/table/sys_user_preference/${PREF_ROW}`,
      'POST /api/now/table/sys_user_preference',
      'POST /api/now/table/sys_ui_view',
    ]);
    expect(json(writes[0]?.body)).toEqual({ value: OTHER });
    expect(json(writes[1]?.body)).toMatchObject({
      name: 'updateSetForScopeglobal',
      value: OTHER,
      type: 'string',
    });
  });

  it('does not switch when the set is already current', async () => {
    const e = await start({ tiers: ['elevated', 'write'] });
    e.on(currentUpdateSet(false, 'Synthetic work'));
    echoCreate(e, 'sys_ui_view');
    const r = await e.call('table_create', {
      table: 'sys_ui_view',
      fields: { name: 'x' },
      updateSetId: UPDATE_SET_ID,
    });
    expect(r.isError).toBe(false);
    expect(r.data).not.toHaveProperty('updateSetSwitched');
    expect(e.writes()).toHaveLength(1);
  });

  it('is refused on non-metadata tables, complete sets and Default sets', async () => {
    const e = await start({ tiers: ['elevated', 'write'] });
    const notMetadata = await e.error('table_create', {
      table: 'incident',
      fields: { short_description: 'x' },
      updateSetId: UPDATE_SET_ID,
    });
    expect(notMetadata).toMatchObject({ code: 'VALIDATION_ERROR', argument: 'updateSetId' });

    e.on(currentUpdateSet(false, 'Done', { state: 'complete' }));
    const done = await e.error('table_create', {
      table: 'sys_ui_view',
      fields: { name: 'x' },
      updateSetId: UPDATE_SET_ID,
    });
    expect(done).toMatchObject({ code: 'VALIDATION_ERROR', argument: 'updateSetId' });

    e.on(currentUpdateSet(true, 'Default'));
    const dflt = await e.error('table_create', {
      table: 'sys_ui_view',
      fields: { name: 'x' },
      updateSetId: UPDATE_SET_ID,
    });
    expect(dflt['code']).toBe('DEFAULT_UPDATE_SET');
    expect(e.writes()).toHaveLength(0);
  });
});

describe('a current set that is no longer in progress', () => {
  it('is refused (completing a set leaves the preference pointing at it)', async () => {
    const e = await start({ tiers: ['elevated'] });
    e.on(currentUpdateSet(false, 'Done', { state: 'complete' }));
    const err = await e.error('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(err['code']).toBe('DEFAULT_UPDATE_SET');
    expect(String(err['message'])).toContain('"complete"');
    expect(e.writes()).toHaveLength(0);
  });

  it('goes ahead with the check off and reports where the change went', async () => {
    const e = await start({ tiers: ['elevated'], requireNonDefault: false });
    e.on(currentUpdateSet(false, 'Done', { state: 'complete', landIn: '2'.repeat(32) }));
    echoCreate(e, 'sys_ui_view');
    const r = await e.call('table_create', { table: 'sys_ui_view', fields: { name: 'x' } });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({ sysId: '2'.repeat(32), name: 'Elsewhere' });
  });
});
