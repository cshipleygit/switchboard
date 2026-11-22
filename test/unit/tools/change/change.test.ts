import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createItsmEnv, json, queryOf, writesOf, type ItsmEnv } from '../../../helpers/itsm.js';

const CHG = 'b'.repeat(32);
const TEMPLATE = '9'.repeat(32);

let env: ItsmEnv;
beforeEach(async () => {
  env = await createItsmEnv();
  env.on(({ url }) => {
    if (url.pathname === '/api/now/table/sys_choice') {
      return json({ result: [{ label: 'Scheduled', value: '-2' }] });
    }
    return undefined;
  });
  env.on(({ method, url }) => {
    if (method === 'GET' && url.pathname === '/api/now/table/change_request') {
      return queryOf(url) === 'number=CHG0030001'
        ? json({ result: [{ sys_id: CHG }] })
        : json({ result: [{ number: 'CHG0030001' }] });
    }
    if (url.pathname === `/api/now/table/change_request/${CHG}`) {
      return json({ result: { sys_id: CHG, number: 'CHG0030001' } });
    }
    return undefined;
  });
});
afterEach(async () => {
  await env.close();
});

describe('change_search', () => {
  it('builds one query from the filters', async () => {
    const r = await env.call('change_search', {
      text: 'patch',
      type: 'normal',
      state: 'scheduled',
      plannedAfter: '2026-01-31',
      query: 'risk=high',
    });
    expect(r.isError).toBe(false);
    const q = env.requests.find((x) => x.url.pathname === '/api/now/table/change_request');
    expect(queryOf(q!.url)).toBe(
      'short_descriptionLIKEpatch^ORnumberLIKEpatch^type=normal^state=-2' +
        '^start_date>=2026-01-31 00:00:00^risk=high^ORDERBYDESCopened_at',
    );
  });

  it('refuses a malformed date', async () => {
    const e = await env.error('change_search', { plannedAfter: 'soon' });
    expect(e['code']).toBe('VALIDATION_ERROR');
  });
});

describe('change reads through SN-CHG', () => {
  it('change_get returns the record and its tasks', async () => {
    env.on(({ url }) =>
      url.pathname === `/api/sn_chg_rest/change/${CHG}/task`
        ? json({ result: [{ number: { value: 'CTASK1' } }] })
        : undefined,
    );
    const r = await env.call('change_get', { id: 'CHG0030001' });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sysId: CHG, tasks: { count: 1 } });
  });

  it('change_next_states, change_templates_list and change_conflict_status', async () => {
    env.on(({ url }) => {
      if (url.pathname.endsWith('/nextstates')) return json({ result: { states: ['implement'] } });
      if (url.pathname.endsWith('/standard/template')) return json({ result: [{ name: 't' }] });
      if (url.pathname.endsWith('/conflict')) return json({ result: { state: 'running' } });
      return undefined;
    });
    expect((await env.call('change_next_states', { id: CHG })).data).toMatchObject({
      nextStates: { states: ['implement'] },
    });
    expect((await env.call('change_templates_list', { text: 'os' })).data).toMatchObject({
      count: 1,
    });
    expect((await env.call('change_conflict_status', { id: CHG })).data).toMatchObject({
      conflict: { state: 'running' },
    });
    const t = env.requests.find((x) => x.url.pathname.endsWith('/standard/template'));
    expect(t!.url.searchParams.get('sysparm_query')).toBe('short_descriptionLIKEos');
  });

  it('maps a 403 to SN_FORBIDDEN', async () => {
    env.on(({ url }) =>
      url.pathname.endsWith('/nextstates') ? { status: 403, body: { error: {} } } : undefined,
    );
    expect((await env.error('change_next_states', { id: CHG }))['code']).toBe('SN_FORBIDDEN');
  });
});

describe('change writes', () => {
  it('creates a normal change at the normal endpoint', async () => {
    env.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/sn_chg_rest/change/normal'
        ? json({ result: { number: { value: 'CHG1' } } })
        : undefined,
    );
    const r = await env.call('change_create', {
      type: 'normal',
      shortDescription: 'Upgrade',
      fields: { risk: '2' },
    });
    expect(r.isError).toBe(false);
    expect(writesOf(env)[0]?.body).toEqual({ risk: '2', short_description: 'Upgrade' });
  });

  it('creates a standard change from a template, and checks templateId', async () => {
    env.on(({ method, url }) =>
      method === 'POST' && url.pathname === `/api/sn_chg_rest/change/standard/${TEMPLATE}`
        ? json({ result: {} })
        : undefined,
    );
    expect(
      (
        await env.call('change_create', {
          type: 'standard',
          templateId: TEMPLATE,
          shortDescription: 'x',
        })
      ).isError,
    ).toBe(false);
    expect(
      (await env.error('change_create', { type: 'standard', shortDescription: 'x' }))['code'],
    ).toBe('VALIDATION_ERROR');
    expect(
      (
        await env.error('change_create', {
          type: 'normal',
          templateId: TEMPLATE,
          shortDescription: 'x',
        })
      )['code'],
    ).toBe('VALIDATION_ERROR');
  });

  it('refuses password fields and system fields', async () => {
    const e = await env.error('change_create', {
      type: 'emergency',
      shortDescription: 'x',
      fields: { u_secret: 'p' },
    });
    expect(e['code']).toBe('FIELD_FORBIDDEN');
    expect(writesOf(env)).toHaveLength(0);
  });

  it('updates by number with PATCH and refuses an empty update', async () => {
    env.on(({ method, url }) =>
      method === 'PATCH' && url.pathname === `/api/sn_chg_rest/change/${CHG}`
        ? json({ result: { sys_id: { value: CHG } } })
        : undefined,
    );
    expect(
      (await env.call('change_update', { id: 'CHG0030001', fields: { state: '-1' } })).isError,
    ).toBe(false);
    expect(writesOf(env)[0]?.body).toEqual({ state: '-1' });
    expect((await env.error('change_update', { id: CHG, fields: {} }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('adds a task and starts a conflict check', async () => {
    env.on(({ method, url }) => {
      if (method !== 'POST') return undefined;
      if (url.pathname === `/api/sn_chg_rest/change/${CHG}/task`) return json({ result: {} });
      if (url.pathname === `/api/sn_chg_rest/change/${CHG}/conflict`) {
        return json({ result: { state: 'requested' } });
      }
      return undefined;
    });
    expect(
      (await env.call('change_task_create', { changeId: CHG, shortDescription: 'Backup' })).isError,
    ).toBe(false);
    const c = await env.call('change_conflict_check', { id: CHG });
    expect(c.data).toMatchObject({ started: true });
    expect(writesOf(env)).toHaveLength(2);
  });

  it('maps a 403 on a write to SN_FORBIDDEN', async () => {
    env.on(({ method }) => (method === 'POST' ? { status: 403, body: { error: {} } } : undefined));
    expect(
      (await env.error('change_create', { type: 'normal', shortDescription: 'x' }))['code'],
    ).toBe('SN_FORBIDDEN');
  });
});
