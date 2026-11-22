/** Update-set and CI/CD tools (SPEC §8.10, M16). Synthetic data only. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  ME_ID,
  UPDATE_SET_ID,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';

const OTHER = '2'.repeat(32);
const PROGRESS = '3'.repeat(32);
const SCOPE = '4'.repeat(32);
const NEW_SET = '5'.repeat(32);

let env: WriteEnv | undefined;

afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  await env?.close();
  env = await createWriteEnv({ tiers: ['write', 'elevated'], profiles: ['developer'], ...options });
  return env;
}

const json = (buf: Buffer | undefined): unknown => JSON.parse(buf?.toString('utf8') ?? '{}');

function progressBody(status = '0', extra: Record<string, unknown> = {}): unknown {
  return {
    result: {
      links: {
        progress: { id: PROGRESS, url: `https://example/api/sn_cicd/progress/${PROGRESS}` },
        ...extra,
      },
      status,
      status_label: status === '2' ? 'Successful' : 'Pending',
      status_message: '',
      status_detail: '',
      error: '',
      percent_complete: status === '2' ? 100 : 0,
    },
  };
}

function setRow(id: string, fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    sys_id: id,
    name: 'Feature work',
    state: 'in progress',
    is_default: 'false',
    application: 'global',
    'application.name': 'Global',
    'application.scope': 'global',
    ...fields,
  };
}

function answerSet(e: WriteEnv, id: string, fields: Record<string, unknown> = {}): void {
  e.on(({ method, url }) =>
    method === 'GET' && url.pathname === `/api/now/table/sys_update_set/${id}`
      ? reply({ result: setRow(id, fields) })
      : undefined,
  );
}

describe('update_set_list', () => {
  it('builds the query from state, application and text, newest first', async () => {
    const e = await start();
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_update_set'
        ? reply({ result: [setRow(UPDATE_SET_ID)] }, 200)
        : undefined,
    );
    const r = await e.call('update_set_list', {
      state: 'in progress',
      application: 'x_acme_app',
      text: 'feature',
    });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(1);
    const lists = (): URLSearchParams[] =>
      e.requests
        .filter((x) => x.url.pathname === '/api/now/table/sys_update_set')
        .map((x) => x.url.searchParams);
    const q = lists()[0];
    expect(q?.get('sysparm_query')).toBe(
      'nameLIKEfeature^ORdescriptionLIKEfeature^state=in progress^application.scope=x_acme_app^ORDERBYDESCsys_updated_on',
    );
    expect(q?.get('sysparm_fields')).toContain('is_default');

    await e.call('update_set_list', { application: SCOPE });
    expect(lists().at(-1)?.get('sysparm_query')).toBe(
      `application=${SCOPE}^ORDERBYDESCsys_updated_on`,
    );
  });

  it('refuses a bad application or text', async () => {
    const e = await start();
    expect(await e.error('update_set_list', { application: 'Bad Scope' })).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'application',
    });
    expect(await e.error('update_set_list', { text: 'a^b' })).toMatchObject({
      code: 'VALIDATION_ERROR',
    });
    expect(e.requests).toHaveLength(0);
  });
});

describe('update_set_get', () => {
  it('returns the set, counts by type and recent changes', async () => {
    const e = await start();
    answerSet(e, UPDATE_SET_ID);
    e.on(({ url }) => {
      if (url.pathname === '/api/now/stats/sys_update_xml') {
        return reply({
          result: [
            { stats: { count: '3' }, groupby_fields: [{ field: 'type', value: 'Script Include' }] },
            { stats: { count: '1' }, groupby_fields: [{ field: 'type', value: '' }] },
          ],
        });
      }
      if (url.pathname === '/api/now/table/sys_update_xml') {
        return reply({
          result: [
            {
              name: `sys_script_include_${OTHER}`,
              type: 'Script Include',
              target_name: 'Helper',
              action: 'INSERT_OR_UPDATE',
              sys_updated_on: '2026-11-22 10:00:00',
            },
          ],
        });
      }
      return undefined;
    });
    const r = await e.call('update_set_get', { id: UPDATE_SET_ID });
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toMatchObject({ sysId: UPDATE_SET_ID, name: 'Feature work' });
    expect(r.data['changeCount']).toBe(4);
    expect(r.data['countsByType']).toEqual({ 'Script Include': 3, '(none)': 1 });
    expect(r.data['changes']).toHaveLength(1);
    expect(r.data['changesShown']).toBe(1);
    const stats = e.requests.find((q) => q.url.pathname === '/api/now/stats/sys_update_xml');
    expect(stats?.url.searchParams.get('sysparm_group_by')).toBe('type');
    expect(stats?.url.searchParams.get('sysparm_query')).toBe(`update_set=${UPDATE_SET_ID}`);
  });

  it('is NOT_FOUND for an unknown set', async () => {
    const e = await start();
    e.on(({ url }) =>
      url.pathname.startsWith('/api/now/table/sys_update_set/') ? reply({}, 404) : undefined,
    );
    expect((await e.error('update_set_get', { id: OTHER }))['code']).toBe('NOT_FOUND');
  });
});

describe('update_set_current_get', () => {
  it('reports the current set, its application and the per-scope choices', async () => {
    const e = await start();
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference'
        ? reply({
            result: [
              { name: 'sys_update_set', value: UPDATE_SET_ID },
              { name: 'updateSetForScopeglobal', value: UPDATE_SET_ID },
              { name: `updateSetForScope${SCOPE}`, value: OTHER },
              { name: 'updateSetForScopeBad!', value: OTHER },
            ],
          })
        : undefined,
    );
    answerSet(e, UPDATE_SET_ID);
    const r = await e.call('update_set_current_get');
    expect(r.isError).toBe(false);
    expect(r.data['updateSet']).toEqual({
      sysId: UPDATE_SET_ID,
      name: 'Feature work',
      state: 'in progress',
      isDefault: false,
    });
    expect(r.data['application']).toEqual({ sysId: 'global', name: 'Global', scope: 'global' });
    expect(r.data['byScope']).toEqual([
      { scopeSysId: 'global', updateSetId: UPDATE_SET_ID },
      { scopeSysId: SCOPE, updateSetId: OTHER },
    ]);
    expect(r.data['metadataWritesAllowed']).toBe(true);
    expect(r.data).not.toHaveProperty('effective');
  });

  it('names the Default set the platform falls back to when none is chosen', async () => {
    const e = await start();
    e.on(({ url }) => {
      if (url.pathname === '/api/now/table/sys_user_preference') return reply({ result: [] });
      if (url.pathname === '/api/now/table/sys_update_set') {
        return reply({ result: [{ sys_id: OTHER, name: 'Default' }] });
      }
      return undefined;
    });
    const r = await e.call('update_set_current_get');
    expect(r.data).toMatchObject({
      updateSet: null,
      reason: 'none_chosen',
      effective: { sysId: OTHER, name: 'Default', isDefault: true },
      metadataWritesAllowed: false,
    });
  });
});

describe('update_set_create', () => {
  it('creates through the CI/CD API with query parameters', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/sn_cicd/update_set/create'
        ? reply({ result: { update_set_id: NEW_SET, status: '2' } }, 201)
        : undefined,
    );
    answerSet(e, NEW_SET, { name: 'Feature work' });
    const r = await e.call('update_set_create', {
      name: 'Feature work',
      description: 'For a test',
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ created: true, via: 'cicd', updateSet: { sysId: NEW_SET } });
    const post = e.writes()[0];
    expect(post?.url.searchParams.get('update_set_name')).toBe('Feature work');
    expect(post?.url.searchParams.get('description')).toBe('For a test');
    expect(post?.url.searchParams.get('scope')).toBe('global');

    await e.call('update_set_create', { name: 'Feature work', scope: SCOPE });
    const second = e.writes()[1];
    expect(second?.url.searchParams.get('sys_id')).toBe(SCOPE);
    expect(second?.url.searchParams.has('scope')).toBe(false);
  });

  it('reads the new set back by name when the answer carries no id', async () => {
    const e = await start();
    e.on(({ method, url }) => {
      if (method === 'POST' && url.pathname === '/api/sn_cicd/update_set/create') {
        return reply({ result: { status: '2' } });
      }
      if (method === 'GET' && url.pathname === '/api/now/table/sys_update_set') {
        return reply({ result: [{ sys_id: NEW_SET }] });
      }
      return undefined;
    });
    answerSet(e, NEW_SET);
    const r = await e.call('update_set_create', { name: 'Feature work' });
    expect(r.data['updateSet']).toMatchObject({ sysId: NEW_SET });
    const lookup = e.requests.find(
      (q) => q.method === 'GET' && q.url.pathname === '/api/now/table/sys_update_set',
    );
    expect(lookup?.url.searchParams.get('sysparm_query')).toBe(
      'name=Feature work^ORDERBYDESCsys_created_on',
    );
  });

  it('falls back to the Table API when the CI/CD API is refused', async () => {
    const e = await start();
    e.on(({ method, url }) => {
      if (method === 'POST' && url.pathname === '/api/sn_cicd/update_set/create') {
        return reply({ error: { message: 'no role' } }, 403);
      }
      if (method === 'GET' && url.pathname === '/api/now/table/sys_scope') {
        return reply({ result: [{ sys_id: SCOPE }] });
      }
      if (method === 'POST' && url.pathname === '/api/now/table/sys_update_set') {
        return reply({ result: { sys_id: NEW_SET } }, 201);
      }
      return undefined;
    });
    answerSet(e, NEW_SET, { application: SCOPE });
    const r = await e.call('update_set_create', { name: 'Scoped work', scope: 'x_acme_app' });
    expect(r.isError).toBe(false);
    expect(r.data['via']).toBe('table');
    const post = e.writes().find((w) => w.url.pathname === '/api/now/table/sys_update_set');
    expect(json(post?.body)).toEqual({
      name: 'Scoped work',
      application: SCOPE,
      state: 'in progress',
    });
  });

  it('passes other CI/CD errors through and refuses bad input', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/sn_cicd/update_set/create'
        ? reply({ error: { message: 'bad' } }, 400)
        : undefined,
    );
    expect((await e.error('update_set_create', { name: 'X' }))['code']).toBe('SN_BAD_REQUEST');
    expect(await e.error('update_set_create', { name: 'X', scope: 'Not A Scope' })).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'scope',
    });
    expect(await e.error('update_set_create', { name: 'a^b' })).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'name',
    });
  });

  it('is NOT_FOUND when the fallback scope does not exist', async () => {
    const e = await start();
    e.on(({ method, url }) => {
      if (method === 'POST' && url.pathname === '/api/sn_cicd/update_set/create') {
        return reply({}, 404);
      }
      if (url.pathname === '/api/now/table/sys_scope') return reply({ result: [] });
      return undefined;
    });
    const err = await e.error('update_set_create', { name: 'X', scope: 'x_missing' });
    expect(err['code']).toBe('NOT_FOUND');
    expect(e.writes()).toHaveLength(1);
  });
});

describe('update_set_set_current', () => {
  it('upserts both preferences for the API identity', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    e.on(({ method, url }) =>
      method !== 'GET' && url.pathname.startsWith('/api/now/table/sys_user_preference')
        ? reply({ result: { sys_id: 'f'.repeat(32) } }, method === 'POST' ? 201 : 200)
        : undefined,
    );
    const r = await e.call('update_set_set_current', { id: OTHER });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      updateSet: { sysId: OTHER, isDefault: false },
      previous: { sysId: UPDATE_SET_ID, name: 'Synthetic work' },
      changed: true,
      preferences: ['sys_update_set', 'updateSetForScopeglobal'],
    });
    const lookup = e.requests.find(
      (q) =>
        q.url.pathname === '/api/now/table/sys_user_preference' &&
        q.url.searchParams.get('sysparm_query')?.startsWith(`user=${ME_ID}`),
    );
    expect(lookup?.url.searchParams.get('sysparm_query')).toBe(
      `user=${ME_ID}^name=sys_update_set^ORname=updateSetForScopeglobal`,
    );
    const post = e.writes().find((w) => w.method === 'POST');
    expect(json(post?.body)).toEqual({
      user: ME_ID,
      name: 'updateSetForScopeglobal',
      value: OTHER,
      type: 'string',
    });
  });

  it('changes nothing when the set is already current, and refuses a closed set', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    e.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_preference'
        ? reply({
            result: [
              { sys_id: 'f'.repeat(32), name: 'sys_update_set', value: UPDATE_SET_ID },
              { sys_id: 'd'.repeat(32), name: 'updateSetForScopeglobal', value: UPDATE_SET_ID },
            ],
          })
        : undefined,
    );
    const r = await e.call('update_set_set_current', { id: UPDATE_SET_ID });
    expect(r.data).toMatchObject({ changed: false, preferences: [] });
    expect(e.writes()).toHaveLength(0);

    answerSet(e, OTHER, { state: 'complete' });
    expect(await e.error('update_set_set_current', { id: OTHER })).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'id',
    });
  });

  it('needs the write tier', async () => {
    const e = await start({ tiers: [] });
    const names = (await e.harness.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('update_set_current_get');
    expect(names).not.toContain('update_set_set_current');
    expect(names).not.toContain('update_set_create');
  });
});

describe('update_set_complete', () => {
  it('patches state to complete and warns when it was the current set', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Synthetic work'));
    let state = 'in progress';
    e.on(({ method, url }) => {
      if (url.pathname !== `/api/now/table/sys_update_set/${UPDATE_SET_ID}`) return undefined;
      if (method === 'PATCH') {
        state = 'complete';
        return reply({ result: { sys_id: UPDATE_SET_ID, state } });
      }
      return reply({ result: setRow(UPDATE_SET_ID, { name: 'Synthetic work', state }) });
    });
    const r = await e.call('update_set_complete', { id: UPDATE_SET_ID });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      state: 'complete',
      previousState: 'in progress',
      wasCurrent: true,
    });
    expect(json(e.writes()[0]?.body)).toEqual({ state: 'complete' });

    const again = await e.call('update_set_complete', { id: UPDATE_SET_ID });
    expect(again.data['alreadyComplete']).toBe(true);
    expect(e.writes()).toHaveLength(1);
  });

  it('refuses a Default set', async () => {
    const e = await start();
    answerSet(e, OTHER, { is_default: 'true', name: 'Default' });
    expect(await e.error('update_set_complete', { id: OTHER })).toMatchObject({
      code: 'VALIDATION_ERROR',
      argument: 'id',
    });
    expect(e.writes()).toHaveLength(0);
  });

  it('asks for confirmation on production', async () => {
    const e = await start({ environment: 'production', productionAllowTiers: ['write'] });
    const r = await e.call('update_set_complete', { id: OTHER });
    expect(r.data['status']).toBe('confirmation_required');
    expect(e.requests).toHaveLength(0);
  });
});

describe('CI/CD update set operations', () => {
  it('update_set_retrieve sends query parameters and returns the progress', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/sn_cicd/update_set/retrieve'
        ? reply(progressBody())
        : undefined,
    );
    const r = await e.call('update_set_retrieve', {
      updateSetId: OTHER,
      updateSourceId: SCOPE,
      autoPreview: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      progressId: PROGRESS,
      status: 0,
      statusLabel: 'Pending',
      done: false,
      percentComplete: 0,
    });
    expect(String(r.data['next'])).toContain('cicd_progress_get');
    const q = e.writes()[0]?.url.searchParams;
    expect(q?.get('update_set_id')).toBe(OTHER);
    expect(q?.get('update_source_id')).toBe(SCOPE);
    expect(q?.get('auto_preview')).toBe('true');
    expect(q?.has('cleanup_retrieved')).toBe(false);
  });

  it('update_set_retrieve reports a missing CI/CD plugin', async () => {
    const e = await start();
    e.on(({ method }) => (method === 'POST' ? reply({}, 404) : undefined));
    expect((await e.error('update_set_retrieve', { updateSetId: OTHER }))['code']).toBe(
      'SN_API_UNAVAILABLE',
    );
  });

  it('update_set_preview posts to the remote set and maps 404 to NOT_FOUND', async () => {
    const e = await start();
    let status = 200;
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === `/api/sn_cicd/update_set/preview/${OTHER}`
        ? reply(status === 200 ? progressBody('1') : {}, status)
        : undefined,
    );
    const r = await e.call('update_set_preview', { remoteUpdateSetId: OTHER });
    expect(r.data).toMatchObject({ status: 1, done: false });
    status = 404;
    expect((await e.error('update_set_preview', { remoteUpdateSetId: OTHER }))['code']).toBe(
      'NOT_FOUND',
    );
  });

  it('update_set_commit always needs confirmation, then sends force_commit in the body', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === `/api/sn_cicd/update_set/commit/${OTHER}`
        ? reply(progressBody())
        : undefined,
    );
    const args = { remoteUpdateSetId: OTHER, forceCommit: true };
    const first = await e.call('update_set_commit', args);
    expect(first.data['status']).toBe('confirmation_required');
    expect(String(first.data['summary'])).toContain('force commit');
    expect(e.requests).toHaveLength(0);
    const r = await e.call('update_set_commit', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError).toBe(false);
    expect(json(e.writes()[0]?.body)).toEqual({ force_commit: 'true' });
  });

  it('update_set_back_out always needs confirmation and rolls back installs by default', async () => {
    const e = await start();
    e.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/sn_cicd/update_set/back_out'
        ? reply(progressBody())
        : undefined,
    );
    const first = await e.call('update_set_back_out', { updateSetId: OTHER });
    expect(first.data['status']).toBe('confirmation_required');
    const r = await e.call('update_set_back_out', {
      updateSetId: OTHER,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError).toBe(false);
    const q = e.writes()[0]?.url.searchParams;
    expect(q?.get('update_set_id')).toBe(OTHER);
    expect(q?.get('rollback_installs')).toBe('true');
  });

  it('the CI/CD operations need the elevated tier', async () => {
    const e = await start({ tiers: ['write'] });
    const tools = await e.harness.client.listTools();
    const names = tools.tools.map((t) => t.name);
    expect(names).toContain('update_set_create');
    expect(names).not.toContain('update_set_retrieve');
    expect(names).not.toContain('update_set_commit');
  });

  it('answers SN_UNAVAILABLE on an unexpected body', async () => {
    const e = await start();
    e.on(({ method }) => (method === 'POST' ? reply({ nope: true }) : undefined));
    expect((await e.error('update_set_retrieve', { updateSetId: OTHER }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
  });
});

describe('cicd_progress_get', () => {
  it('returns the compact progress with result links', async () => {
    const e = await start({ tiers: [] });
    e.on(({ url }) =>
      url.pathname === `/api/sn_cicd/progress/${PROGRESS}`
        ? reply(
            progressBody('2', {
              results: { id: OTHER, url: 'https://example/results' },
              bogus: 'not a link',
            }),
          )
        : undefined,
    );
    const r = await e.call('cicd_progress_get', { progressId: PROGRESS });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      progressId: PROGRESS,
      status: 2,
      statusLabel: 'Successful',
      percentComplete: 100,
      done: true,
    });
    expect(Object.keys(r.data['links'] as object).sort()).toEqual(['progress', 'results']);
    expect(r.data).not.toHaveProperty('next');
  });

  it('refuses a bad id, maps 404 to NOT_FOUND, and needs a status', async () => {
    const e = await start({ tiers: [] });
    // Schema checks run in the SDK before the handler (a protocol-level error result).
    expect((await e.call('cicd_progress_get', { progressId: 'nope' })).isError).toBe(true);
    expect(e.requests).toHaveLength(0);
    let body: unknown = {};
    let status = 404;
    e.on(({ url }) =>
      url.pathname.startsWith('/api/sn_cicd/progress/') ? reply(body, status) : undefined,
    );
    expect((await e.error('cicd_progress_get', { progressId: PROGRESS }))['code']).toBe(
      'NOT_FOUND',
    );
    status = 200;
    body = { result: { status: 'weird' } };
    expect((await e.error('cicd_progress_get', { progressId: PROGRESS }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
  });
});

describe('update_set_current_get on a completed current set', () => {
  it('says metadata writes are not allowed', async () => {
    const e = await start();
    e.on(currentUpdateSet(false, 'Done', { state: 'complete' }));
    const r = await e.call('update_set_current_get');
    expect(r.data['metadataWritesAllowed']).toBe(false);
    expect(r.data['updateSet']).toMatchObject({ state: 'complete' });
  });
});
