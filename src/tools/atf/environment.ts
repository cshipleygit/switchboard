/**
 * `atf_environment_check` (SPEC §11.5): a read-only prerequisites report with pass / warn /
 * fail / unknown per row and a fix-it hint. switchboard never changes these settings itself.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { resultBase } from '../generic/common.js';
import { runnerState, scheduledRunnerUrl, text, type RunnerState } from './common.js';

type Status = 'pass' | 'warn' | 'fail' | 'unknown';

interface Check {
  readonly name: string;
  readonly status: Status;
  readonly detail: string;
  readonly hint?: string;
  readonly runnerUrl?: string;
}

const PLUGINS = [
  ['com.glide.automated_testing_framework', 'Automated Test Framework'],
  ['com.glide.continuousdelivery', 'CI/CD REST API'],
] as const;

const ROLES = ['admin', 'atf_test_designer', 'atf_test_admin', 'sn_cicd.sys_ci_automation'];

/** Runs one read; a refused or failed read is reported as `unknown`, auth failures stop. */
async function read(
  ctx: ToolContext,
  table: string,
  query: string,
  fields: string[],
  limit = 50,
): Promise<SnRecord[] | SnError> {
  const client = await ctx.instance.client();
  try {
    return (await listRecords(client, table, { query, fields, limit })).records;
  } catch (err) {
    if (!(err instanceof SnError) || err.code === 'AUTH_FAILED' || err.code === 'AUTH_REQUIRED') {
      throw err;
    }
    return err;
  }
}

const unknown = (name: string, err: SnError): Check => ({
  name,
  status: 'unknown',
  detail: `could not be read (${err.code})`,
});

export const atfEnvironmentCheck = defineTool({
  name: 'atf_environment_check',
  title: 'Check ATF prerequisites',
  description:
    'Report whether the instance is ready for ATF: plugins, the sn_atf.runner.enabled property, the API identity roles, the ACLs needed to write step input values, and online client test runners (needed for UI steps). Read-only: pass / warn / fail / unknown per check with a fix-it hint. Run it before building or running tests.',
  group: 'atf',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput }),
  handler: async (_args, ctx) => {
    const checks: Check[] = [];

    const plugins = await read(ctx, 'v_plugin', `idIN${PLUGINS.map(([id]) => id).join(',')}`, [
      'id',
      'active',
    ]);
    for (const [id, label] of PLUGINS) {
      const name = `plugin ${label} (${id})`;
      if (plugins instanceof SnError) {
        checks.push(unknown(name, plugins));
        continue;
      }
      const state = text(
        plugins.find((r) => text(r, 'id') === id),
        'active',
      );
      checks.push(
        state === 'active' || state === 'true'
          ? { name, status: 'pass', detail: 'active' }
          : {
              name,
              status: 'fail',
              detail: state === '' ? 'not installed' : state,
              hint: 'An admin activates the plugin (System Definition › Plugins).',
            },
      );
    }

    const props = await read(ctx, 'sys_properties', 'name=sn_atf.runner.enabled', ['value'], 2);
    const runner = 'property sn_atf.runner.enabled';
    if (props instanceof SnError) checks.push(unknown(runner, props));
    else {
      const value = text(props[0], 'value');
      checks.push(
        value === 'true'
          ? { name: runner, status: 'pass', detail: 'true' }
          : {
              name: runner,
              status: 'fail',
              detail: value === '' ? 'not set (off)' : value,
              hint: 'An admin sets it to true (Automated Test Framework › Administration › Properties). Tests cannot run until then.',
            },
      );
    }

    const roles = await read(
      ctx,
      'sys_user_has_role',
      `user=javascript:gs.getUserID()^role.nameIN${ROLES.join(',')}^state=active`,
      ['role.name'],
      100,
    );
    if (roles instanceof SnError) {
      checks.push(unknown('roles for authoring', roles), unknown('roles for running', roles));
    } else {
      const held = new Set(roles.map((r) => text(r, 'role.name')));
      const has = (...names: string[]): boolean => names.some((n) => held.has(n));
      checks.push(
        has('admin', 'atf_test_designer', 'atf_test_admin')
          ? { name: 'roles for authoring', status: 'pass', detail: [...held].sort().join(', ') }
          : {
              name: 'roles for authoring',
              status: 'fail',
              detail: 'none of atf_test_designer, atf_test_admin, admin',
              hint: 'Grant the API identity atf_test_designer (or atf_test_admin).',
            },
        has('admin', 'sn_cicd.sys_ci_automation')
          ? {
              name: 'roles for running',
              status: 'pass',
              detail: 'sn_cicd.sys_ci_automation or admin',
            }
          : {
              name: 'roles for running',
              status: 'fail',
              detail: 'none of sn_cicd.sys_ci_automation, admin',
              hint: 'Grant the API identity sn_cicd.sys_ci_automation to start suite runs.',
            },
      );
    }

    const aclName = 'ATF step value ACLs (writing step inputs)';
    const acls = await read(
      ctx,
      'sys_security_acl',
      'name=sys_variable_value^active=true^operation.nameINcreate,write^conditionLIKEsys_atf_step',
      ['operation.name', 'decision_type'],
    );
    if (acls instanceof SnError) checks.push(unknown(aclName, acls));
    else {
      const ops = new Set(
        acls
          .filter((r) => text(r, 'decision_type') !== 'deny')
          .map((r) => text(r, 'operation.name')),
      );
      const missing = ['create', 'write'].filter((op) => !ops.has(op));
      checks.push(
        missing.length === 0
          ? {
              name: aclName,
              status: 'pass',
              detail: 'create and write allowed for sys_atf_step values',
            }
          : {
              name: aclName,
              status: 'warn',
              detail: `no allow ACL for ${missing.join(' and ')}`,
              hint: "Step inputs can't be written until an admin adds the ATF step value ACLs; see the README. Steps without inputs, tests and suites still work.",
            },
      );
    }

    // Runners: only an online scheduled (or cloud) runner with a recent check-in takes a CI/CD
    // run; a manual runner is not used (PDI, 2026-11-23). Shared with atf_suite_run.
    const runnerName = 'client test runner (UI steps)';
    const url = scheduledRunnerUrl((await ctx.instance.client()).origin);
    let state: RunnerState | SnError;
    try {
      state = await runnerState(ctx);
    } catch (err) {
      if (!(err instanceof SnError) || err.code === 'AUTH_FAILED' || err.code === 'AUTH_REQUIRED') {
        throw err;
      }
      state = err;
    }
    if (state instanceof SnError) checks.push({ ...unknown(runnerName, state), runnerUrl: url });
    else {
      const parts = [
        state.scheduled > 0 ? `${state.scheduled} scheduled` : '',
        state.cloud > 0 ? `${state.cloud} cloud` : '',
        state.manual > 0 ? `${state.manual} manual` : '',
      ].filter((p) => p !== '');
      const online = parts.length === 0 ? 'none online' : `online: ${parts.join(', ')}`;
      checks.push(
        state.usable > 0
          ? {
              name: runnerName,
              status: 'pass',
              detail: `${state.usable} usable (${state.describe.join(', ')}); ${online}`,
              runnerUrl: url,
            }
          : {
              name: runnerName,
              status: 'warn',
              detail: `${online}${state.stale > 0 ? `; ${state.stale} not checked in for over 3 minutes` : ''}; none scheduled and checked in`,
              hint: 'UI steps run by atf_suite_run need a scheduled client test runner: open runnerUrl in a browser signed in to the instance (or run "switchboard runner") and keep it the visible tab (a manual runner is not used; a background tab picks runs up late), or use a cloud runner (runInCloud). Server steps run without one.',
              runnerUrl: url,
            },
      );
    }

    const worst = (['fail', 'unknown', 'warn'] as const).find((s) =>
      checks.some((c) => c.status === s),
    );
    return { ...resultBase(ctx), overall: worst ?? 'pass', checks };
  },
});
