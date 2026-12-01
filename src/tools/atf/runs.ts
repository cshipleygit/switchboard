/**
 * `atf_suite_run`, `atf_run_status` and `atf_run_results` (SPEC §11.4, §11.6). Runs are
 * non-blocking: the run call returns a CI/CD progress id, the status call polls it and pulls out
 * the result id, and the results call reads the suite result through SN-CICD and the test and
 * step results through the Table API.
 *
 * Tables and choice values confirmed on the PDI (`npm run pdi:atf:run-probe`, 2026-11-23):
 * `sys_atf_test_result.parent` → `sys_atf_test_suite_result`; step results are
 * `sys_atf_test_result_step` rows linked by `test_result` (and to the step by `step`); test and
 * step status values include `success`, `success_with_warnings`, `failure`, `error`, `skipped`,
 * `canceled`; child suite results link by `sys_atf_test_suite_result.parent`.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { apiUrl } from '../../sn/urls.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { resultBase } from '../generic/common.js';
import { cicdPost, progressIdInput, progressOf } from '../updateset/common.js';
import {
  ATF_ROLES,
  LINK_TABLE,
  STEP_TABLE,
  SUITE_TABLE,
  resolveByName,
  runnerState,
  scheduledRunnerUrl,
  sysIdArg,
  text,
} from './common.js';
import { cleanupAfterResults, type CleanupOutcome } from './temp-suite.js';

export const SUITE_RESULT_TABLE = 'sys_atf_test_suite_result';
export const TEST_RESULT_TABLE = 'sys_atf_test_result';
export const STEP_RESULT_TABLE = 'sys_atf_test_result_step';

/** Statuses that count as failed for `failedOnly`. */
const FAILED = ['failure', 'error'] as const;
const MAX_TESTS = 50;
const MAX_STEPS_PER_TEST = 50;
const MAX_CHILD_SUITES = 50;
const MAX_TEST_OUTPUT = 1000;
const MAX_STEP_OUTPUT = 2000;

export const POLL_NOTE =
  'Poll atf_run_status with progressId (at most every 10 s) until done is true.';

/** Browser and OS names and versions the CI/CD API takes as free text. */
export const runnerText = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,39}$/, 'letters, digits, spaces, dots, dashes only')
    .optional()
    .describe(`${what} the client test runner must have (UI steps only), e.g. "chrome".`);

const cut = (v: string, max: number): { value: string; truncated?: true } =>
  v.length <= max ? { value: v } : { value: v.slice(0, max), truncated: true };

function num(v: unknown): number | null {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  return null;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');

// ---------------------------------------------------------------------------
// atf_suite_run

/**
 * True when an active step of a test in the suite or its child suites runs in the UI
 * (`step_config.step_env.name=UI`; PDI, 2026-11-23). Child suites up to 5 levels.
 */
async function suiteHasUiSteps(ctx: ToolContext, suiteId: string): Promise<boolean> {
  const client = await ctx.instance.client();
  const suites = [suiteId];
  let level = [suiteId];
  for (let depth = 0; depth < 5 && level.length > 0 && suites.length <= MAX_CHILD_SUITES; depth++) {
    const { records } = await listRecords(client, SUITE_TABLE, {
      query: `parentIN${level.join(',')}`,
      fields: ['sys_id'],
      limit: MAX_CHILD_SUITES,
    });
    level = records
      .map((r) => text(r, 'sys_id'))
      .filter((id) => SYS_ID.test(id) && !suites.includes(id));
    suites.push(...level);
  }
  const links = await listRecords(client, LINK_TABLE, {
    query: `test_suiteIN${suites.join(',')}`,
    fields: ['test'],
    limit: 1000,
  });
  const tests = [
    ...new Set(links.records.map((l) => text(l, 'test')).filter((t) => SYS_ID.test(t))),
  ];
  for (let i = 0; i < tests.length; i += 100) {
    const { records } = await listRecords(client, STEP_TABLE, {
      query: `testIN${tests.slice(i, i + 100).join(',')}^active=true^step_config.step_env.name=UI`,
      fields: ['sys_id'],
      limit: 1,
    });
    if (records.length > 0) return true;
  }
  return false;
}

/** `ATF_RUNNER_MISSING` unless a fresh scheduled or cloud runner is online (SPEC §11.4). */
async function assertRunner(ctx: ToolContext, suiteId: string): Promise<void> {
  if (!(await suiteHasUiSteps(ctx, suiteId))) return;
  await assertRunnerOnline(ctx, 'suite');
}

/** The runner check for a run with UI steps (`what`: the suite or the test). */
export async function assertRunnerOnline(ctx: ToolContext, what: 'suite' | 'test'): Promise<void> {
  const state = await runnerState(ctx);
  if (state.usable > 0) return;
  const client = await ctx.instance.client();
  const url = scheduledRunnerUrl(client.origin);
  const why =
    state.manual > 0 && state.scheduled === 0
      ? 'only a manual runner is online, and CI/CD runs are not given to manual runners'
      : state.stale > 0
        ? 'the runners listed online have not checked in for over 3 minutes'
        : 'no runner is online';
  throw new SnError(
    'ATF_RUNNER_MISSING',
    `The ${what} has UI steps, but no scheduled client test runner can take the run (${why}); nothing was started`,
    {
      hint: `Open ${url} in a browser signed in to the instance (or run "switchboard runner ${ctx.instance.alias}"), keep it the visible tab, then run again. runInCloud uses a cloud runner; skipRunnerCheck starts the run anyway.`,
      data: {
        runnerUrl: url,
        onlineRunners: {
          manual: state.manual,
          scheduled: state.scheduled,
          cloud: state.cloud,
          stale: state.stale,
        },
      },
    },
  );
}

export const atfSuiteRun = defineTool({
  name: 'atf_suite_run',
  title: 'Run an ATF test suite',
  description:
    'Start a run of an ATF test suite (by suiteId or exact suiteName); returns a progressId at once. Poll atf_run_status (at most every 10 s), then atf_run_results. A suite with UI steps needs a scheduled client test runner online (or runInCloud): without one nothing starts and ATF_RUNNER_MISSING gives the runner URL. Needs sn_atf.runner.enabled=true.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    suiteId: sysIdArg('suite')
      .optional()
      .describe('The suite sys_id (32 hex characters). Use suiteId or suiteName, not both.'),
    suiteName: z
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe('The exact suite name (use suiteId or suiteName, not both).'),
    browserName: runnerText('Browser name'),
    browserVersion: runnerText('Browser version'),
    osName: runnerText('Operating system name'),
    osVersion: runnerText('Operating system version'),
    runInCloud: z
      .boolean()
      .optional()
      .describe('Run UI steps on a cloud runner instead of a browser tab (default false).'),
    performanceRun: z.boolean().optional().describe('Run as a performance run (default false).'),
    skipRunnerCheck: z
      .boolean()
      .optional()
      .describe('Start even if no scheduled runner is online for UI steps (default false).'),
  }),
  summary: (args) => ({
    action: 'Start an ATF suite run',
    target: `suite ${args.suiteId ?? args.suiteName ?? ''}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    if ((args.suiteId === undefined) === (args.suiteName === undefined)) {
      throw new ValidationError('suiteId', 'give exactly one of suiteId or suiteName');
    }
    const suite = await resolveByName(
      ctx,
      SUITE_TABLE,
      'suite',
      args.suiteId ?? args.suiteName ?? '',
      args.suiteId === undefined ? 'suiteName' : 'suiteId',
    );
    if (args.runInCloud !== true && args.skipRunnerCheck !== true) {
      await assertRunner(ctx, suite.sysId);
    }
    const client = await ctx.instance.client();
    const { progress } = await cicdPost(
      client,
      ['testsuite', 'run'],
      {
        test_suite_sys_id: suite.sysId,
        browser_name: args.browserName,
        browser_version: args.browserVersion,
        os_name: args.osName,
        os_version: args.osVersion,
        run_in_cloud: args.runInCloud,
        is_performance_run: args.performanceRun,
      },
      'plugin',
    );
    if (progress.progressId === '') {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow started the run without a progress id');
    }
    return {
      ...resultBase(ctx),
      suiteId: suite.sysId,
      suiteName: suite.name,
      progressId: progress.progressId,
      status: progress.status,
      statusLabel: progress.statusLabel,
      ...(progress.statusMessage === '' ? {} : { statusMessage: progress.statusMessage }),
      next: POLL_NOTE,
    };
  },
});

// ---------------------------------------------------------------------------
// atf_run_status

export const atfRunStatus = defineTool({
  name: 'atf_run_status',
  title: 'ATF run status',
  description:
    'Status of an ATF run started by atf_suite_run or atf_test_run: 0 Pending, 1 Running, 2 Successful, 3 Failed, 4 Canceled, with percent and message. Poll no more than every 10 s. Once done is true, pass resultId to atf_run_results (a failed run still has results).',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({ instance: instanceInput, progressId: progressIdInput }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      apiUrl(client.origin, 'sn_cicd', ['progress', args.progressId]),
      { kind: 'record' },
    );
    const progress = progressOf(res.body, res.status);
    if (progress.status === null) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a progress without a status', {
        httpStatus: res.status,
      });
    }
    const resultId = progress.links['results']?.id ?? '';
    return {
      ...resultBase(ctx),
      progressId: progress.progressId || args.progressId,
      status: progress.status,
      statusLabel: progress.statusLabel,
      statusMessage: progress.statusMessage,
      ...(progress.statusDetail === '' ? {} : { statusDetail: progress.statusDetail }),
      ...(progress.error === '' ? {} : { error: progress.error }),
      percentComplete: progress.percentComplete,
      done: progress.done,
      ...(SYS_ID.test(resultId) ? { resultId } : {}),
      next: progress.done
        ? SYS_ID.test(resultId)
          ? 'Read the outcome with atf_run_results and this resultId.'
          : 'The run finished without a result id (see statusMessage).'
        : POLL_NOTE,
    };
  },
});

// ---------------------------------------------------------------------------
// atf_run_results

/** The suite result and its child suite results (breadth first, up to MAX_CHILD_SUITES). */
async function suiteResultIds(ctx: ToolContext, resultId: string): Promise<string[]> {
  const client = await ctx.instance.client();
  const ids = [resultId];
  let level = [resultId];
  for (let depth = 0; depth < 5 && level.length > 0 && ids.length <= MAX_CHILD_SUITES; depth++) {
    const { records } = await listRecords(client, SUITE_RESULT_TABLE, {
      query: `parentIN${level.join(',')}`,
      fields: ['sys_id'],
      limit: MAX_CHILD_SUITES,
    });
    level = records
      .map((r) => text(r, 'sys_id'))
      .filter((id) => SYS_ID.test(id) && !ids.includes(id));
    ids.push(...level);
  }
  return ids.slice(0, MAX_CHILD_SUITES + 1);
}

function stepResultOf(r: SnRecord) {
  const output = cut(text(r, 'output'), MAX_STEP_OUTPUT);
  return {
    stepResultId: text(r, 'sys_id'),
    order: num(r['order']),
    status: text(r, 'status'),
    stepId: text(r, 'step'),
    stepConfig: text(r, 'step.step_config.name'),
    stepDescription: text(r, 'step.description'),
    summary: text(r, 'summary'),
    output: output.value,
    ...(output.truncated ? { outputTruncated: true } : {}),
    startTime: text(r, 'start_time'),
    runTime: text(r, 'run_time'),
  };
}

function childSuiteOf(v: unknown): Record<string, unknown> | undefined {
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, value] of Object.entries(o)) {
    if (!/^[a-z_]{1,60}$/.test(k)) continue;
    if (typeof value === 'string') out[k] = value.slice(0, 200);
    else if (typeof value === 'number' || typeof value === 'boolean') out[k] = value;
  }
  return out;
}

export const atfRunResults = defineTool({
  name: 'atf_run_results',
  title: 'ATF run results',
  description:
    'Results of a finished ATF suite run (resultId from atf_run_status): suite status, duration and counts, then the test results (failed ones only unless failedOnly is false). includeSteps adds the step results of those tests (failed steps only while failedOnly is true), with their summary and output. Removes an atf_test_run temporary suite (results stay).',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    resultId: sysIdArg('suite result').describe(
      'The resultId from atf_run_status (32 hex characters).',
    ),
    includeSteps: z
      .boolean()
      .optional()
      .describe('Add the step results of the listed tests (default false).'),
    failedOnly: z
      .boolean()
      .optional()
      .describe('List only failed or errored tests and steps (default true).'),
  }),
  handler: async (args, ctx) => {
    const failedOnly = args.failedOnly ?? true;
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      apiUrl(client.origin, 'sn_cicd', ['testsuite', 'results', args.resultId]),
      { kind: 'record' },
    );
    const body = (res.body as { result?: unknown } | null | undefined)?.result;
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
        httpStatus: res.status,
      });
    }
    const r = body as Record<string, unknown>;
    const children = Array.isArray(r['child_suite_results'])
      ? r['child_suite_results']
          .slice(0, MAX_CHILD_SUITES)
          .map(childSuiteOf)
          .filter((c): c is Record<string, unknown> => c !== undefined)
      : [];
    const suite = {
      name: str(r['test_suite_name']),
      status: str(r['test_suite_status']),
      duration: str(r['test_suite_duration']),
      counts: {
        success: num(r['rolledup_test_success_count']),
        failure: num(r['rolledup_test_failure_count']),
        error: num(r['rolledup_test_error_count']),
        skip: num(r['rolledup_test_skip_count']),
      },
      ...(children.length === 0 ? {} : { childSuites: children }),
    };

    const parents = await suiteResultIds(ctx, args.resultId);
    const testQuery = [
      `parentIN${parents.join(',')}`,
      ...(failedOnly ? [`statusIN${FAILED.join(',')}`] : []),
      'ORDERBYstart_time',
    ].join('^');
    const tests = await listRecords(client, TEST_RESULT_TABLE, {
      query: testQuery,
      fields: [
        'sys_id',
        'test',
        'test_name',
        'test.name',
        'status',
        'start_time',
        'end_time',
        'run_time',
        'output',
        'first_failing_step',
        'parent',
      ],
      limit: MAX_TESTS,
    });

    const stepsByTest = new Map<string, ReturnType<typeof stepResultOf>[]>();
    let stepsTruncated = false;
    if (args.includeSteps === true) {
      for (const t of tests.records) {
        const id = text(t, 'sys_id');
        if (!SYS_ID.test(id)) continue;
        const steps = await listRecords(client, STEP_RESULT_TABLE, {
          query: [
            `test_result=${id}`,
            ...(failedOnly ? [`statusIN${FAILED.join(',')}`] : []),
            'ORDERBYorder',
          ].join('^'),
          fields: [
            'sys_id',
            'order',
            'status',
            'step',
            'step.step_config.name',
            'step.description',
            'summary',
            'output',
            'start_time',
            'run_time',
          ],
          limit: MAX_STEPS_PER_TEST,
        });
        if (steps.nextOffset !== undefined) stepsTruncated = true;
        stepsByTest.set(id, steps.records.map(stepResultOf));
      }
    }

    const testResults = tests.records.map((t) => {
      const id = text(t, 'sys_id');
      const output = cut(text(t, 'output'), MAX_TEST_OUTPUT);
      const steps = stepsByTest.get(id);
      return {
        testResultId: id,
        testId: text(t, 'test'),
        testName: text(t, 'test_name') || text(t, 'test.name'),
        status: text(t, 'status'),
        startTime: text(t, 'start_time'),
        endTime: text(t, 'end_time'),
        runTime: text(t, 'run_time'),
        output: output.value,
        ...(output.truncated ? { outputTruncated: true } : {}),
        ...(text(t, 'first_failing_step') === ''
          ? {}
          : { firstFailingStepResultId: text(t, 'first_failing_step') }),
        ...(text(t, 'parent') === args.resultId ? {} : { suiteResultId: text(t, 'parent') }),
        ...(steps === undefined ? {} : { steps }),
      };
    });

    // SPEC §11.4 item 4.4a: remove an atf_test_run temporary suite; never fails this call.
    let tempSuiteCleanup: CleanupOutcome | undefined;
    try {
      tempSuiteCleanup = await cleanupAfterResults(ctx, args.resultId);
    } catch (err) {
      if (!(err instanceof SnError)) throw err;
      tempSuiteCleanup = { status: 'failed', suiteId: '', reason: err.message, code: err.code };
    }

    return {
      ...resultBase(ctx),
      resultId: args.resultId,
      suite,
      failedOnly,
      tests: testResults,
      ...(tests.nextOffset === undefined ? {} : { testsTruncated: true }),
      ...(stepsTruncated ? { stepsTruncated: true } : {}),
      ...(testResults.length === 0 && failedOnly
        ? { note: 'No failed tests. Pass failedOnly: false to list every test result.' }
        : {}),
      ...(tempSuiteCleanup === undefined ? {} : { tempSuiteCleanup }),
    };
  },
});
