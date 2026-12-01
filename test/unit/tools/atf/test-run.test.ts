/**
 * `atf_test_run` and the temporary-suite cleanup (SPEC §11.4 item 4; M27). An in-memory Table API
 * holds the user's update set preference, so the switch to switchboard's scratch set and back is
 * checked on real rows. Synthetic data only.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Row, TableStore } from '../../../helpers/catalogadmin.js';
import {
  ME_ID,
  WRITE_TABLES,
  createWriteEnv,
  reply,
  type SeenRequest,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';
import {
  ATF_TABLES,
  CFG,
  OTHER_TEST,
  TEST_ID,
  atfStore,
  useAtfStore,
} from '../../../helpers/atf.js';
import {
  SCRATCH_SET_NAME,
  TEMP_MARKER,
  TEMP_PREFIX,
  tempSuiteName,
} from '../../../../src/tools/atf/temp-suite.js';

const id = (n: number): string => n.toString(16).padStart(32, '0');
const USER_SET = id(0xa01);
const PREF = id(0xa02);
const PROGRESS = id(0x901);
const RESULT = id(0x902);
const TEMP_OLD = id(0xb01);
const TEMP_RUNNING = id(0xb02);
const TEMP_UNSTARTED = id(0xb03);
const NOT_OURS = id(0xb04);
const runPath = '/api/sn_cicd/testsuite/run';

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

function store(extra: Record<string, Row[]> = {}): TableStore {
  return atfStore({
    extra: {
      sys_update_set: [
        {
          sys_id: USER_SET,
          name: 'My work',
          state: 'in progress',
          is_default: 'false',
          application: 'global',
        },
      ],
      sys_user_preference: [{ sys_id: PREF, user: ME_ID, name: 'sys_update_set', value: USER_SET }],
      sys_atf_test_suite_result: [],
      sys_atf_test_result: [],
      ...extra,
    },
  });
}

async function start(s: TableStore, options: WriteEnvOptions = {}): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...ATF_TABLES },
    tiers: ['atf'],
    profiles: ['developer'],
    ...options,
  });
  useAtfStore(env, s);
  // Later handlers win: the identity, the run POST, and the suite result with its suite fields.
  env.on((req) =>
    req.method === 'GET' && req.url.pathname === '/api/now/table/sys_user'
      ? reply({ result: [{ sys_id: ME_ID, user_name: 'synthetic', name: 'Synthetic' }] })
      : undefined,
  );
  env.on((req) =>
    req.method === 'POST' && req.url.pathname === runPath
      ? reply({
          result: { links: { progress: { id: PROGRESS } }, status: '0', status_label: 'Pending' },
        })
      : undefined,
  );
  env.on((req) => {
    const m = /^\/api\/now\/table\/sys_atf_test_suite_result\/([0-9a-f]{32})$/.exec(
      req.url.pathname,
    );
    if (req.method !== 'GET' || m === null) return undefined;
    const row = s.rows('sys_atf_test_suite_result').find((r) => r['sys_id'] === m[1]);
    if (row === undefined) return reply({ error: { message: 'No Record found' } }, 404);
    const suite = s.rows('sys_atf_test_suite').find((r) => r['sys_id'] === row['test_suite']);
    return reply({
      result: {
        status: row['status'],
        test_suite: row['test_suite'],
        'test_suite.name': suite?.['name'] ?? '',
        'test_suite.description': suite?.['description'] ?? '',
      },
    });
  });
  return env;
}

const currentPref = (s: TableStore) =>
  s.rows('sys_user_preference').filter((r) => r['user'] === ME_ID);
const isPrefPatch = (q: SeenRequest) =>
  q.method !== 'GET' && q.url.pathname.startsWith('/api/now/table/sys_user_preference');
const bodyOf = (q: SeenRequest) =>
  JSON.parse(q.body.toString('utf8') || '{}') as Record<string, string>;

describe('atf_test_run', () => {
  it('runs one test through a temporary suite in the scratch set and switches back', async () => {
    const s = store();
    const e = await start(s);
    const r = await e.call('atf_test_run', { testId: TEST_ID, runInCloud: true });
    expect(r.isError).toBe(false);

    const suite = s.rows('sys_atf_test_suite').find((x) => x['name']?.startsWith(TEMP_PREFIX));
    expect(suite).toMatchObject({
      name: tempSuiteName('Synthetic test'),
      description: TEMP_MARKER,
    });
    const link = s
      .rows('sys_atf_test_suite_test')
      .find((x) => x['test_suite'] === suite?.['sys_id']);
    expect(link?.['test']).toBe(TEST_ID);
    const scratch = s.rows('sys_update_set').find((x) => x['name'] === SCRATCH_SET_NAME);
    expect(scratch?.['state']).toBe('in progress');

    expect(r.data).toMatchObject({
      testId: TEST_ID,
      testName: 'Synthetic test',
      tempSuite: { sysId: suite?.['sys_id'], name: suite?.['name'] },
      scratchUpdateSet: { sysId: scratch?.['sys_id'], name: SCRATCH_SET_NAME },
      progressId: PROGRESS,
      cleanup: 'after_results',
    });
    const run = e.writes().find((q) => q.url.pathname === runPath);
    expect(run?.url.searchParams.get('test_suite_sys_id')).toBe(suite?.['sys_id']);

    // The suite was created while the scratch set was current; afterwards the user's set is back.
    const order = e
      .writes()
      .map((q) =>
        isPrefPatch(q) ? `pref:${bodyOf(q)['value'] ?? q.method}` : `${q.method} ${q.url.pathname}`,
      );
    const suitePost = order.indexOf('POST /api/now/table/sys_atf_test_suite');
    expect(order.slice(0, suitePost)).toContain(`pref:${scratch?.['sys_id']}`);
    const restore = order.indexOf(`pref:${USER_SET}`, suitePost);
    expect(restore).toBeGreaterThan(suitePost);
    // The run starts before the switch back, so the platform's schedule records land in scratch.
    expect(order.indexOf(`POST ${runPath}`)).toBeGreaterThan(suitePost);
    expect(order.indexOf(`POST ${runPath}`)).toBeLessThan(restore);
    expect(currentPref(s)).toEqual([
      expect.objectContaining({ sys_id: PREF, name: 'sys_update_set', value: USER_SET }),
    ]);
  });

  it('reuses the scratch set and restores "no set chosen" by deleting the rows it added', async () => {
    const s = store({
      sys_user_preference: [],
      sys_update_set: [
        {
          sys_id: id(0xa09),
          name: SCRATCH_SET_NAME,
          state: 'in progress',
          is_default: 'false',
          application: 'global',
        },
      ],
    });
    const e = await start(s);
    expect((await e.call('atf_test_run', { testId: TEST_ID, runInCloud: true })).isError).toBe(
      false,
    );
    expect(s.rows('sys_update_set').filter((x) => x['name'] === SCRATCH_SET_NAME)).toHaveLength(1);
    expect(currentPref(s)).toEqual([]);
  });

  it('refuses an inactive test and a script step without elevated, creating nothing', async () => {
    const s = store({
      sys_atf_step: [
        { sys_id: id(0xc01), test: TEST_ID, step_config: CFG.script, active: 'true', order: '100' },
      ],
    });
    const e = await start(s);
    expect((await e.error('atf_test_run', { testId: OTHER_TEST }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect((await e.error('atf_test_run', { testId: TEST_ID }))['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toEqual([]);
  });

  it('removes the temporary suite again when the run cannot start', async () => {
    const s = store();
    const e = await start(s);
    e.on((req) =>
      req.method === 'POST' && req.url.pathname === runPath
        ? reply({ error: { message: 'Not authorized' } }, 403)
        : undefined,
    );
    const err = await e.error('atf_test_run', { testId: TEST_ID, runInCloud: true });
    expect(err['code']).toBe('SN_FORBIDDEN');
    expect(s.rows('sys_atf_test_suite').filter((x) => x['name']?.startsWith(TEMP_PREFIX))).toEqual(
      [],
    );
    expect(currentPref(s)[0]?.['value']).toBe(USER_SET);
  });

  it('keeps the temporary suite when the run POST timed out (outcome unknown)', async () => {
    const s = store();
    const e = await start(s, {
      setup: (pool) => {
        pool
          .intercept({ path: (p) => p.startsWith(runPath), method: 'POST' })
          .replyWithError(new Error('socket hang up'));
      },
    });
    const err = await e.error('atf_test_run', { testId: TEST_ID, runInCloud: true });
    expect(err['code']).toBe('TIMEOUT_UNKNOWN_OUTCOME');
    expect(
      s.rows('sys_atf_test_suite').filter((x) => x['name']?.startsWith(TEMP_PREFIX)),
    ).toHaveLength(1);
    expect(currentPref(s)[0]?.['value']).toBe(USER_SET);
  });

  it('names both sets when switching back fails', async () => {
    const s = store();
    const e = await start(s);
    e.on((req) =>
      isPrefPatch(req) && bodyOf(req)['value'] === USER_SET
        ? reply({ error: { message: 'ACL Exception' } }, 403)
        : undefined,
    );
    const err = await e.error('atf_test_run', { testId: TEST_ID, runInCloud: true });
    expect(err['code']).toBe('SN_FORBIDDEN');
    expect(String(err['message'])).toContain(
      `switch the current update set back from ${SCRATCH_SET_NAME}`,
    );
    expect(err['previousUpdateSetId']).toBe(USER_SET);
  });

  it('sweeps finished and abandoned temporary suites, never running ones or ones without the marker', async () => {
    const temp = (sysId: string, created = '2026-11-30 08:00:00') => ({
      sys_id: sysId,
      name: `${TEMP_PREFIX}old`,
      description: TEMP_MARKER,
      active: 'true',
      parent: '',
      sys_created_on: created,
    });
    const s = store({
      sys_atf_test_suite: [
        temp(TEMP_OLD),
        temp(TEMP_RUNNING),
        temp(TEMP_UNSTARTED, '2020-01-01 00:00:00'),
        { ...temp(NOT_OURS), description: 'made by hand' },
      ],
      sys_atf_test_suite_result: [
        {
          sys_id: id(0xd01),
          test_suite: TEMP_OLD,
          status: 'failure',
          sys_created_on: '2026-11-30 08:01:00',
        },
        {
          sys_id: id(0xd02),
          test_suite: TEMP_RUNNING,
          status: 'running',
          sys_created_on: '2026-11-30 08:01:00',
        },
      ],
    });
    const e = await start(s);
    const r = await e.call('atf_test_run', { testId: TEST_ID, runInCloud: true });
    expect(r.data['sweep']).toEqual({ deleted: 2, left: 1, failed: 0 });
    const ids = s.rows('sys_atf_test_suite').map((x) => x['sys_id']);
    expect(ids).not.toContain(TEMP_OLD);
    expect(ids).not.toContain(TEMP_UNSTARTED);
    expect(ids).toContain(TEMP_RUNNING);
    expect(ids).toContain(NOT_OURS);
    expect(s.rows('sys_atf_test_suite_result')).toHaveLength(2);
  });
});

describe('atf_run_results cleanup', () => {
  const resultsBody = {
    result: { test_suite_name: '', test_suite_status: 'success', rolledup_test_success_count: 1 },
  };

  async function withResult(status: string, suite: Row, options: WriteEnvOptions = {}) {
    const s = store({
      sys_atf_test_suite: [suite],
      sys_atf_test_suite_result: [
        { sys_id: RESULT, test_suite: suite['sys_id'] as string, status },
      ],
      sys_atf_test_result: [
        {
          sys_id: id(0xe01),
          parent: RESULT,
          test: TEST_ID,
          test_name: 'Synthetic test',
          status: 'success',
        },
      ],
    });
    const e = await start(s, options);
    e.on((req) =>
      req.method === 'GET' && req.url.pathname === `/api/sn_cicd/testsuite/results/${RESULT}`
        ? reply(resultsBody)
        : undefined,
    );
    return { s, e };
  }

  const tempSuite: Row = {
    sys_id: TEMP_OLD,
    name: `${TEMP_PREFIX}Synthetic test`,
    description: TEMP_MARKER,
    active: 'true',
    parent: '',
  };

  it('deletes the temporary suite of a finished run and keeps the results', async () => {
    const { s, e } = await withResult('success', tempSuite);
    const r = await e.call('atf_run_results', { resultId: RESULT });
    expect(r.data['tempSuiteCleanup']).toEqual({ status: 'deleted', suiteId: TEMP_OLD });
    expect(s.rows('sys_atf_test_suite').map((x) => x['sys_id'])).not.toContain(TEMP_OLD);
    expect(s.rows('sys_atf_test_suite_result')).toHaveLength(1);
    expect(s.rows('sys_atf_test_result')).toHaveLength(1);
    expect(currentPref(s)[0]?.['value']).toBe(USER_SET);
  });

  it('leaves it while the run is still going, and on a production instance', async () => {
    const running = await withResult('running', tempSuite);
    expect(
      (await running.e.call('atf_run_results', { resultId: RESULT })).data['tempSuiteCleanup'],
    ).toMatchObject({
      status: 'left',
      reason: 'the run has not finished',
    });
    await running.e.close();
    env = undefined;

    const prod = await withResult('success', tempSuite, {
      environment: 'production',
      productionAllowTiers: ['atf'],
      allowProductionElevated: true,
    });
    const out = (await prod.e.call('atf_run_results', { resultId: RESULT })).data[
      'tempSuiteCleanup'
    ];
    expect(out).toMatchObject({ status: 'left' });
    expect(String((out as { reason: string }).reason)).toMatch(/production/);
    expect(prod.e.writes()).toEqual([]);
  });

  it('never touches a suite without the marker, and writes nothing without the atf tier', async () => {
    const mine = await withResult('success', { ...tempSuite, description: 'made by hand' });
    const r = await mine.e.call('atf_run_results', { resultId: RESULT });
    expect(r.data['tempSuiteCleanup']).toBeUndefined();
    expect(mine.e.writes()).toEqual([]);
    await mine.e.close();
    env = undefined;

    const readOnly = await withResult('success', tempSuite, { tiers: [] });
    const out = (await readOnly.e.call('atf_run_results', { resultId: RESULT })).data[
      'tempSuiteCleanup'
    ];
    expect(out).toMatchObject({ status: 'left' });
    expect(readOnly.e.writes()).toEqual([]);
  });
});
