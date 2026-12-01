/**
 * `atf_test_run` (SPEC §11.4 item 4, §11.6): runs one ATF test through a temporary suite that
 * lives in switchboard's scratch update set, so the user's update set records nothing. The
 * temporary suite is deleted after the run, by `atf_run_results` or by the sweep at the start of
 * the next `atf_test_run`; run results are kept.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { loadStepConfig, runsScript } from '../../sn/atf-inputs.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { tableRecordUrl } from '../../sn/urls.js';
import { assertTiers } from '../../permissions/tiers.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { resultBase } from '../generic/common.js';
import { cicdPost } from '../updateset/common.js';
import {
  ATF_ROLES,
  LINK_TABLE,
  STEP_TABLE,
  SUITE_TABLE,
  TEST_TABLE,
  insert,
  sysIdArg,
  text,
} from './common.js';
import { POLL_NOTE, assertRunnerOnline, runnerText } from './runs.js';
import {
  TEMP_MARKER,
  sweepTempSuites,
  tempSuiteName,
  withScratchUpdateSet,
  type SweepReport,
} from './temp-suite.js';

async function readTest(ctx: ToolContext, testId: string): Promise<{ name: string }> {
  const client = await ctx.instance.client();
  const res = await client.get<{ result?: unknown }>(
    tableRecordUrl(client.origin, TEST_TABLE, testId, {
      sysparm_fields: 'sys_id,name,active',
      sysparm_exclude_reference_link: true,
    }),
    { kind: 'record' },
  );
  const row = res.body?.result as SnRecord | undefined;
  if (!SYS_ID.test(text(row, 'sys_id'))) {
    throw new SnError('NOT_FOUND', `testId: no ATF test with sys_id ${testId}`);
  }
  if (text(row, 'active') === 'false') {
    throw new ValidationError('testId', 'the test is inactive; activate it with atf_test_update');
  }
  return { name: text(row, 'name') };
}

/** The test's active steps: whether any runs in the UI, and whether any runs script. */
async function stepKinds(
  ctx: ToolContext,
  testId: string,
): Promise<{ ui: boolean; script: boolean }> {
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, STEP_TABLE, {
    query: `test=${testId}^active=true`,
    fields: ['step_config', 'step_config.step_env.name'],
    limit: 1000,
  });
  const ui = records.some((r) => text(r, 'step_config.step_env.name') === 'UI');
  let script = false;
  for (const config of new Set(records.map((r) => text(r, 'step_config')))) {
    if (!SYS_ID.test(config)) continue;
    if (runsScript(await loadStepConfig(client, config))) {
      script = true;
      break;
    }
  }
  return { ui, script };
}

export const atfTestRun = defineTool({
  name: 'atf_test_run',
  title: 'Run one ATF test',
  description:
    'Run one ATF test without making a suite: switchboard wraps it in a temporary suite in its own scratch update set (your update set records nothing) and returns a progressId. Poll atf_run_status, then atf_run_results, which also removes the temporary suite; the results stay. UI steps need a scheduled runner online (or runInCloud), as for atf_suite_run.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    testId: sysIdArg('test').describe('The test sys_id (32 hex characters), from atf_test_list.'),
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
    action: 'Run one ATF test through a temporary suite',
    target: `test ${args.testId}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const test = await readTest(ctx, args.testId);
    const kinds = await stepKinds(ctx, args.testId);
    if (kinds.script) assertTiers(ctx.instance.tierState, ['elevated']);
    if (kinds.ui && args.runInCloud !== true && args.skipRunnerCheck !== true) {
      await assertRunnerOnline(ctx, 'test');
    }

    // Leftovers from earlier runs first (the atf tier is on: the gate checked it, and on
    // production this call was confirmed). A failed sweep never stops this run.
    let sweep: SweepReport | undefined;
    let sweepError: string | undefined;
    try {
      sweep = await sweepTempSuites(ctx);
    } catch (err) {
      if (!(err instanceof SnError)) throw err;
      sweepError = err.code;
    }

    const client = await ctx.instance.client();
    const name = tempSuiteName(test.name);
    const removeSuite = (suiteId: string) =>
      client
        .request('DELETE', tableRecordUrl(client.origin, SUITE_TABLE, suiteId), { kind: 'record' })
        .catch(() => undefined);
    // The run POST happens while the scratch set is still current: starting a CI/CD run makes
    // ServiceNow record a "CICD adhoc schedule" and a scheduled suite run in the current update
    // set (PDI, 2026-11-30), and those must not land in the user's set either.
    const created = await withScratchUpdateSet(client, async () => {
      const suiteId = await insert(ctx, SUITE_TABLE, {
        name,
        description: TEMP_MARKER,
        active: true,
      });
      try {
        await insert(ctx, LINK_TABLE, { test_suite: suiteId, test: args.testId, order: 100 });
      } catch (err) {
        await removeSuite(suiteId);
        throw err;
      }
      try {
        const { progress } = await cicdPost(
          client,
          ['testsuite', 'run'],
          {
            test_suite_sys_id: suiteId,
            browser_name: args.browserName,
            browser_version: args.browserVersion,
            os_name: args.osName,
            os_version: args.osVersion,
            run_in_cloud: args.runInCloud,
            is_performance_run: args.performanceRun,
          },
          'plugin',
        );
        return { suiteId, progress };
      } catch (err) {
        // Nothing started, so remove the suite. After a timeout the run may have started: the
        // suite stays and a later sweep removes it once that run has finished.
        if (err instanceof SnError && err.code !== 'TIMEOUT_UNKNOWN_OUTCOME') {
          await removeSuite(suiteId);
        }
        throw err;
      }
    });
    const { suiteId, progress } = created.value;
    if (progress.progressId === '') {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow started the run without a progress id');
    }
    return {
      ...resultBase(ctx),
      testId: args.testId,
      testName: test.name,
      tempSuite: { sysId: suiteId, name },
      scratchUpdateSet: created.scratchSet,
      progressId: progress.progressId,
      status: progress.status,
      statusLabel: progress.statusLabel,
      ...(progress.statusMessage === '' ? {} : { statusMessage: progress.statusMessage }),
      cleanup: 'after_results',
      ...(sweep === undefined ? {} : { sweep }),
      ...(sweepError === undefined ? {} : { sweepError }),
      next: `${POLL_NOTE} Then call atf_run_results: it removes the temporary suite and keeps the results.`,
    };
  },
});
