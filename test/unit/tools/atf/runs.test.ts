/** ATF execution (SPEC §11.4, §11.6; M21): suite runs, run status, run results. Synthetic data only. */
import { afterEach, describe, expect, it } from 'vitest';
import type { TableStore } from '../../../helpers/catalogadmin.js';
import {
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';
import {
  ATF_TABLES,
  OTHER_TEST,
  SUITE_ID,
  TEST_ID,
  atfStore,
  useAtfStore,
} from '../../../helpers/atf.js';

const id = (n: number): string => n.toString(16).padStart(32, '0');
const PROGRESS = id(0x901);
const RESULT = id(0x902);
const CHILD_RESULT = id(0x903);
const TR_FAIL = id(0x911);
const TR_OK = id(0x912);
const TR_CHILD = id(0x913);
const SR1 = id(0x921);
const SR2 = id(0x922);
const SR3 = id(0x923);

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(store: TableStore, options: WriteEnvOptions = {}): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...ATF_TABLES },
    tiers: ['atf'],
    profiles: ['developer'],
    ...options,
  });
  env.on(currentUpdateSet(false));
  useAtfStore(env, store);
  return env;
}

const progressBody = (status: string, extra: Record<string, unknown> = {}) => ({
  result: {
    links: {
      progress: { id: PROGRESS, url: `https://example.invalid/api/sn_cicd/progress/${PROGRESS}` },
      ...extra,
    },
    status,
    status_label: { '0': 'Pending', '1': 'Running', '2': 'Successful', '3': 'Failed' }[status],
    status_message: status === '1' ? 'Running test suite' : '',
    percent_complete: status === '1' ? 40 : status === '0' ? 0 : 100,
  },
});

const runPath = '/api/sn_cicd/testsuite/run';

describe('atf_suite_run', () => {
  it('resolves the suite by name, starts the run and returns the progress id', async () => {
    const e = await start(atfStore());
    e.on((req) =>
      req.method === 'POST' && req.url.pathname === runPath ? reply(progressBody('0')) : undefined,
    );
    const r = await e.call('atf_suite_run', {
      suiteName: 'Synthetic suite',
      browserName: 'chrome',
      runInCloud: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({
      suiteId: SUITE_ID,
      suiteName: 'Synthetic suite',
      progressId: PROGRESS,
      status: 0,
      statusLabel: 'Pending',
    });
    expect(String(r.data['next'])).toContain('atf_run_status');
    const posts = e.writes();
    expect(posts).toHaveLength(1);
    const params = (posts[0] as { url: URL }).url.searchParams;
    expect(params.get('test_suite_sys_id')).toBe(SUITE_ID);
    expect(params.get('browser_name')).toBe('chrome');
    expect(params.get('run_in_cloud')).toBe('true');
    expect(params.has('is_performance_run')).toBe(false);
    expect(params.has('test_suite_name')).toBe(false);
  });

  it('needs exactly one of suiteId and suiteName, and an existing suite, before posting', async () => {
    const e = await start(atfStore());
    expect((await e.error('atf_suite_run', {}))['code']).toBe('VALIDATION_ERROR');
    expect(
      (await e.error('atf_suite_run', { suiteId: SUITE_ID, suiteName: 'Synthetic suite' }))['code'],
    ).toBe('VALIDATION_ERROR');
    expect((await e.error('atf_suite_run', { suiteName: 'No such suite' }))['code']).toBe(
      'NOT_FOUND',
    );
    expect((await e.error('atf_suite_run', { suiteId: id(0x999) }))['code']).toBe('NOT_FOUND');
    // A bad runner name is refused by the input schema.
    const bad = await e.call('atf_suite_run', { suiteId: SUITE_ID, browserName: 'x&y' });
    expect(bad.isError).toBe(true);
    expect(e.writes()).toHaveLength(0);
  });

  it('reports a missing CI/CD API and does not retry the POST', async () => {
    const e = await start(atfStore());
    e.on((req) =>
      req.method === 'POST' && req.url.pathname === runPath
        ? reply({ error: { message: 'Requested URI does not represent any resource' } }, 404)
        : undefined,
    );
    const err = await e.error('atf_suite_run', { suiteId: SUITE_ID });
    expect(err['code']).toBe('SN_API_UNAVAILABLE');
    expect(e.writes()).toHaveLength(1);
  });

  it('asks for confirmation on a production instance', async () => {
    const e = await start(atfStore(), {
      environment: 'production',
      productionAllowTiers: ['atf'],
      allowProductionElevated: true,
    });
    e.on((req) =>
      req.method === 'POST' && req.url.pathname === runPath ? reply(progressBody('0')) : undefined,
    );
    const first = await e.call('atf_suite_run', { suiteId: SUITE_ID });
    expect(first.data['status']).toBe('confirmation_required');
    expect(e.writes()).toHaveLength(0);
    const second = await e.call('atf_suite_run', {
      suiteId: SUITE_ID,
      confirmToken: first.data['confirmToken'],
    });
    expect(second.data['progressId']).toBe(PROGRESS);
  });
});

describe('atf_suite_run runner check (UI steps)', () => {
  const UI_CFG = id(0x951);
  const UI_STEP = id(0x952);
  const ago = (seconds: number) =>
    new Date(Date.now() - seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

  /** The suite holds TEST_ID, whose one active step runs in the UI. */
  function uiStore(): TableStore {
    const s = atfStore({
      extra: {
        sys_atf_test_suite_test: [
          { sys_id: id(0x953), test_suite: SUITE_ID, test: TEST_ID, order: '1' },
        ],
      },
    });
    s.insert('sys_atf_step_config', {
      sys_id: UI_CFG,
      name: 'Open a Catalog Item',
      step_env: id(0x602), // UI
      active: 'true',
    });
    s.insert('sys_atf_step', {
      sys_id: UI_STEP,
      test: TEST_ID,
      step_config: UI_CFG,
      order: '1',
      active: 'true',
    });
    return s;
  }

  function agents(e: WriteEnv, rows: Array<Record<string, string>>): void {
    e.on((req) =>
      req.method === 'GET' && req.url.pathname === '/api/now/table/sys_atf_agent'
        ? reply({ result: rows })
        : undefined,
    );
  }

  const postRun = (e: WriteEnv) =>
    e.on((req) =>
      req.method === 'POST' && req.url.pathname === runPath ? reply(progressBody('0')) : undefined,
    );

  it('refuses a UI suite without a runner, with the runner URL, and posts nothing', async () => {
    const e = await start(uiStore());
    agents(e, []);
    postRun(e);
    const err = await e.error('atf_suite_run', { suiteId: SUITE_ID });
    expect(err['code']).toBe('ATF_RUNNER_MISSING');
    expect(String(err['runnerUrl'])).toMatch(
      /\/atf_test_runner\.do\?sysparm_scheduled_tests_only=true$/,
    );
    expect(String(err['hint'])).toContain('switchboard runner');
    expect(e.writes()).toHaveLength(0);
  });

  it('does not count a manual runner or a stale scheduled one', async () => {
    const e = await start(uiStore());
    agents(e, [
      { type: 'manual', is_cloud_runner: 'false', last_checkin: ago(20) },
      { type: 'scheduled', is_cloud_runner: 'false', last_checkin: ago(600) },
    ]);
    const err = await e.error('atf_suite_run', { suiteId: SUITE_ID });
    expect(err['code']).toBe('ATF_RUNNER_MISSING');
    expect(err['onlineRunners']).toEqual({
      manual: 1,
      scheduled: 1,
      cloud: 0,
      stale: 1,
    });
    expect(e.writes()).toHaveLength(0);
  });

  it('starts with a fresh scheduled runner, and skips the check for runInCloud and skipRunnerCheck', async () => {
    const e = await start(uiStore());
    agents(e, [{ type: 'scheduled', is_cloud_runner: 'false', last_checkin: ago(30) }]);
    postRun(e);
    expect((await e.call('atf_suite_run', { suiteId: SUITE_ID })).data['progressId']).toBe(
      PROGRESS,
    );

    const e2 = await start(uiStore());
    agents(e2, []);
    postRun(e2);
    expect((await e2.call('atf_suite_run', { suiteId: SUITE_ID, runInCloud: true })).isError).toBe(
      false,
    );
    expect(
      (await e2.call('atf_suite_run', { suiteId: SUITE_ID, skipRunnerCheck: true })).isError,
    ).toBe(false);
    expect(e2.requests.some((q) => q.url.pathname === '/api/now/table/sys_atf_agent')).toBe(false);
  });

  it('never blocks a server-only suite', async () => {
    const s = uiStore();
    (s.rows('sys_atf_step')[0] as Record<string, string>)['active'] = 'false';
    const e = await start(s);
    agents(e, []);
    postRun(e);
    expect((await e.call('atf_suite_run', { suiteId: SUITE_ID })).isError).toBe(false);
  });
});

describe('atf_run_status', () => {
  const progressPath = `/api/sn_cicd/progress/${PROGRESS}`;

  it('reports a running run with a polling note', async () => {
    const e = await start(atfStore());
    e.on((req) => (req.url.pathname === progressPath ? reply(progressBody('1')) : undefined));
    const r = await e.call('atf_run_status', { progressId: PROGRESS });
    expect(r.data).toMatchObject({ status: 1, done: false, percentComplete: 40 });
    expect(r.data['resultId']).toBeUndefined();
    expect(String(r.data['next'])).toContain('10 s');
  });

  it('pulls out the result id once the run has finished, also for a failed run', async () => {
    const e = await start(atfStore());
    e.on((req) =>
      req.url.pathname === progressPath
        ? reply(
            progressBody('3', {
              results: { id: RESULT, url: `https://example.invalid/x/${RESULT}` },
            }),
          )
        : undefined,
    );
    const r = await e.call('atf_run_status', { progressId: PROGRESS });
    expect(r.data).toMatchObject({
      status: 3,
      statusLabel: 'Failed',
      done: true,
      resultId: RESULT,
    });
    expect(String(r.data['next'])).toContain('atf_run_results');
  });

  it('maps an unknown progress id to NOT_FOUND', async () => {
    const e = await start(atfStore());
    e.on((req) =>
      req.url.pathname.startsWith('/api/sn_cicd/progress/')
        ? reply({ error: { message: 'No record found' } }, 404)
        : undefined,
    );
    expect((await e.error('atf_run_status', { progressId: id(0x998) }))['code']).toBe('NOT_FOUND');
  });
});

describe('atf_run_results', () => {
  const resultsPath = `/api/sn_cicd/testsuite/results/${RESULT}`;

  function resultsStore(): TableStore {
    return atfStore({
      extra: {
        sys_atf_test_suite_result: [
          { sys_id: RESULT, parent: '', test_suite: SUITE_ID, status: 'failure' },
          { sys_id: CHILD_RESULT, parent: RESULT, test_suite: id(0x502), status: 'error' },
        ],
        sys_atf_test_result: [
          {
            sys_id: TR_FAIL,
            parent: RESULT,
            test: TEST_ID,
            test_name: 'Synthetic test',
            status: 'failure',
            start_time: '2026-01-01 10:00:00',
            end_time: '2026-01-01 10:00:05',
            run_time: '5 Seconds',
            output: 'x'.repeat(1500),
            first_failing_step: SR2,
          },
          {
            sys_id: TR_OK,
            parent: RESULT,
            test: OTHER_TEST,
            test_name: 'Other test',
            status: 'success',
            start_time: '2026-01-01 10:00:06',
            output: 'ok',
            first_failing_step: '',
          },
          {
            sys_id: TR_CHILD,
            parent: CHILD_RESULT,
            test: OTHER_TEST,
            test_name: 'Other test',
            status: 'error',
            start_time: '2026-01-01 10:00:07',
            output: 'boom',
            first_failing_step: '',
          },
        ],
        sys_atf_test_result_step: [
          { sys_id: SR1, test_result: TR_FAIL, order: '1', status: 'success', summary: 'ok' },
          {
            sys_id: SR2,
            test_result: TR_FAIL,
            order: '2',
            status: 'failure',
            summary: 'Record not found',
            output: 'Expected 1 record',
          },
          { sys_id: SR3, test_result: TR_FAIL, order: '3', status: 'skipped', summary: '' },
        ],
      },
    });
  }

  function serveResults(e: WriteEnv): void {
    e.on((req) =>
      req.url.pathname === resultsPath
        ? reply({
            result: {
              links: { self: { id: RESULT, url: 'https://example.invalid/x' } },
              test_suite_name: 'Synthetic suite',
              test_suite_status: 'failure',
              test_suite_duration: '12 Seconds',
              rolledup_test_success_count: 1,
              rolledup_test_failure_count: '1',
              rolledup_test_error_count: 1,
              rolledup_test_skip_count: 0,
              child_suite_results: [
                { child_suite_name: 'Child', status: 'error', nested: { dropped: true } },
              ],
            },
          })
        : undefined,
    );
  }

  it('returns the suite summary and the failed tests, including those of child suites', async () => {
    const e = await start(resultsStore());
    serveResults(e);
    const r = await e.call('atf_run_results', { resultId: RESULT });
    expect(r.isError).toBe(false);
    expect(r.data['suite']).toEqual({
      name: 'Synthetic suite',
      status: 'failure',
      duration: '12 Seconds',
      counts: { success: 1, failure: 1, error: 1, skip: 0 },
      childSuites: [{ child_suite_name: 'Child', status: 'error' }],
    });
    const tests = r.data['tests'] as Array<Record<string, unknown>>;
    expect(tests.map((t) => [t['testResultId'], t['status']])).toEqual([
      [TR_FAIL, 'failure'],
      [TR_CHILD, 'error'],
    ]);
    expect(tests[0]).toMatchObject({
      testId: TEST_ID,
      testName: 'Synthetic test',
      firstFailingStepResultId: SR2,
      outputTruncated: true,
    });
    expect((tests[0]?.['output'] as string).length).toBe(1000);
    expect(tests[0]?.['suiteResultId']).toBeUndefined();
    expect(tests[1]?.['suiteResultId']).toBe(CHILD_RESULT);
    expect(tests[0]?.['steps']).toBeUndefined();
  });

  it('adds failed steps with includeSteps, and everything with failedOnly false', async () => {
    const e = await start(resultsStore());
    serveResults(e);
    const failed = await e.call('atf_run_results', { resultId: RESULT, includeSteps: true });
    const first = (failed.data['tests'] as Array<Record<string, unknown>>)[0];
    expect(first?.['steps']).toEqual([
      expect.objectContaining({
        stepResultId: SR2,
        order: 2,
        status: 'failure',
        summary: 'Record not found',
        output: 'Expected 1 record',
      }),
    ]);

    const all = await e.call('atf_run_results', {
      resultId: RESULT,
      includeSteps: true,
      failedOnly: false,
    });
    const tests = all.data['tests'] as Array<Record<string, unknown>>;
    expect(tests).toHaveLength(3);
    const steps = tests.find((t) => t['testResultId'] === TR_FAIL)?.['steps'] as unknown[];
    expect(steps).toHaveLength(3);
    expect(all.data['note']).toBeUndefined();
  });

  it('says so when no test failed, and maps an unknown result id to NOT_FOUND', async () => {
    const store = resultsStore();
    for (const r of store.rows('sys_atf_test_result')) r['status'] = 'success';
    const e = await start(store);
    serveResults(e);
    const r = await e.call('atf_run_results', { resultId: RESULT });
    expect(r.data['tests']).toEqual([]);
    expect(String(r.data['note'])).toContain('failedOnly');

    e.on((req) =>
      req.url.pathname.startsWith('/api/sn_cicd/testsuite/results/') &&
      req.url.pathname !== resultsPath
        ? reply({ error: { message: 'No record found' } }, 404)
        : undefined,
    );
    expect((await e.error('atf_run_results', { resultId: id(0x997) }))['code']).toBe('NOT_FOUND');
  });
});
