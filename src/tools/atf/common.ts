/**
 * Shared pieces of the ATF tools (SPEC §11): inputs, the roles behind `requiredRoles` (read from
 * the PDI ACLs, Platform facts 2026-11-22), id resolution by sys_id or exact name, and the
 * write helpers (POST/PATCH/DELETE with the update-set discipline of SPEC §8.13).
 */
import * as z from 'zod/v4';
import type { ToolContext } from '../../server/define-tool.js';
import {
  InputsForbidden,
  INPUTS_FORBIDDEN_HINT,
  STEP_TABLE,
  type InputValue,
} from '../../sn/atf-inputs.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { freeTextQueryValue, validateEncodedQuery } from '../../validation/encoded-query.js';
import { SYS_ID } from '../../validation/identifiers.js';

/** Every allow ACL on the ATF test, step, suite and link tables names one of these. */
export const ATF_ROLES = ['atf_test_designer', 'atf_test_admin'] as const;
/** `sys_atf_step_config` read also allows `rest_api_explorer` (for one config). */
export const ATF_CONFIG_ROLES = [...ATF_ROLES, 'rest_api_explorer'] as const;

export const TEST_TABLE = 'sys_atf_test';
export const SUITE_TABLE = 'sys_atf_test_suite';
export const LINK_TABLE = 'sys_atf_test_suite_test';
export { STEP_TABLE };

export const MAX_STEPS_PER_CALL = 30;
export const MAX_TESTS_PER_CALL = 50;
/** Longest stored value returned by the read tools before it is cut. */
export const MAX_VALUE_CHARS = 4000;

export const sysIdArg = (what: string) =>
  z
    .string()
    .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
    .describe(`The ${what} sys_id (32 hex characters).`);

export const nameOrIdArg = (what: string) =>
  z.string().min(1).max(160).describe(`The ${what} sys_id, or its exact name.`);

export const updateSetIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .optional()
  .describe(
    'An in-progress update set to make current first (also needs the write tier). Default: the current update set, which must not be the Default one.',
  );

const scalar = z.union([z.string().max(100_000), z.number(), z.boolean(), z.null()]);

export const inputsInput = z
  .record(
    z.string().max(80),
    z.union([
      scalar,
      z.record(
        z.string().max(80),
        z.union([z.string().max(10_000), z.number(), z.boolean(), z.null()]),
      ),
    ]),
  )
  .optional()
  .describe(
    'Input values by input name (see atf_step_config_get), e.g. {"table": "incident", "field_values": {"short_description": "x"}}. References take a sys_id or a name; {{step[\'<step sys_id>\'].<output>}} uses an earlier step\'s output. Catalog steps name variables: variable_values {"acrobat": true}, catalog_conditions "acrobat=true^notesLIKEx".',
  );

export type InputsArg = Readonly<Record<string, InputValue>>;

export const text = (r: SnRecord | undefined, f: string): string => {
  const v = r?.[f];
  return typeof v === 'string' ? v : '';
};

/** A sys_id passes through; a name is looked up exactly. `NOT_FOUND` / `REFERENCE_AMBIGUOUS`. */
export async function resolveByName(
  ctx: ToolContext,
  table: string,
  what: string,
  input: string,
  argument: string,
): Promise<{ sysId: string; name: string }> {
  const value = input.trim();
  const client = await ctx.instance.client();
  const query = SYS_ID.test(value)
    ? `sys_id=${value}`
    : `name=${freeTextQueryValue(value, argument)}`;
  const { records } = await listRecords(client, table, {
    query: validateEncodedQuery(query, argument).query,
    fields: ['sys_id', 'name', 'active'],
    limit: 5,
  });
  if (records.length === 0) {
    throw new SnError('NOT_FOUND', `${argument}: no ATF ${what} matches "${value}"`);
  }
  if (records.length > 1) {
    throw new SnError(
      'REFERENCE_AMBIGUOUS',
      `${argument}: ${records.length} ATF ${what}s are named "${value}"`,
      {
        hint: 'Pass the sys_id of the one you mean.',
        data: {
          candidates: records.map((r) => ({ sysId: text(r, 'sys_id'), active: text(r, 'active') })),
        },
      },
    );
  }
  const row = records[0] as SnRecord;
  return { sysId: text(row, 'sys_id'), name: text(row, 'name') };
}

/** The steps of a test (sys_id, order), sorted by order. */
export async function stepsOf(
  ctx: ToolContext,
  testId: string,
  fields: readonly string[] = [],
): Promise<SnRecord[]> {
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, STEP_TABLE, {
    query: `test=${testId}^ORDERBYorder`,
    fields: [...new Set(['sys_id', 'order', ...fields])],
    limit: 1000,
  });
  return records.filter((r) => SYS_ID.test(text(r, 'sys_id')));
}

export const orderOf = (r: SnRecord): number => {
  const n = Number(text(r, 'order'));
  return Number.isFinite(n) ? n : 0;
};

function createdId(body: { result?: unknown } | null): string {
  const r = body?.result;
  const id =
    r !== null && typeof r === 'object' && !Array.isArray(r)
      ? (r as SnRecord)['sys_id']
      : undefined;
  if (typeof id !== 'string' || !SYS_ID.test(id)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a record without a sys_id');
  }
  return id;
}

export async function insert(
  ctx: ToolContext,
  table: string,
  body: Record<string, unknown>,
): Promise<string> {
  const client = await ctx.instance.client();
  const res = await client.request<{ result?: unknown } | null>(
    'POST',
    tableUrl(client.origin, table, {
      sysparm_fields: 'sys_id',
      sysparm_exclude_reference_link: true,
    }),
    { body: { json: body } },
  );
  return createdId(res.body);
}

export async function patch(
  ctx: ToolContext,
  table: string,
  sysId: string,
  body: Record<string, unknown>,
): Promise<void> {
  const client = await ctx.instance.client();
  await client.request(
    'PATCH',
    tableRecordUrl(client.origin, table, sysId, { sysparm_fields: 'sys_id' }),
    { kind: 'record', body: { json: body } },
  );
}

export async function remove(ctx: ToolContext, table: string, sysId: string): Promise<void> {
  const client = await ctx.instance.client();
  await client.request('DELETE', tableRecordUrl(client.origin, table, sysId), { kind: 'record' });
}

/** The `ATF_INPUTS_FORBIDDEN` error (SPEC §7.7). */
export function inputsForbiddenError(
  err: InputsForbidden,
  stepId: string,
  stepDeleted: boolean,
  extra: Record<string, unknown> = {},
): SnError {
  return new SnError(
    'ATF_INPUTS_FORBIDDEN',
    stepDeleted
      ? 'The step input values could not be written (ServiceNow refused the sys_variable_value write), so the new step was removed again'
      : 'The step input values could not be written (ServiceNow refused the sys_variable_value write); nothing was changed',
    {
      httpStatus: 403,
      ...(err.forbidden.snError === undefined ? {} : { snError: err.forbidden.snError }),
      hint: INPUTS_FORBIDDEN_HINT,
      data: {
        stepId,
        stepDeleted,
        inputsNotWritten: err.notWritten,
        ...(err.written.length === 0 ? {} : { inputsWritten: err.written }),
        ...extra,
      },
    },
  );
}

// ---------------------------------------------------------------------------
// Client test runners (SPEC §11.4, §11.5; PDI 2026-11-23)

/** The scheduled client test runner page (a browser URL, not an API path). */
export const RUNNER_PATH = '/atf_test_runner.do?sysparm_scheduled_tests_only=true';
export const scheduledRunnerUrl = (origin: string): string => `${origin}${RUNNER_PATH}`;

/** Runners check in about every 60 s; an older check-in means the runner is gone. */
export const RUNNER_FRESH_MS = 3 * 60 * 1000;

export interface RunnerState {
  /** Online scheduled or cloud runners with a recent check-in: these pick up CI/CD runs. */
  readonly usable: number;
  readonly manual: number;
  readonly scheduled: number;
  readonly cloud: number;
  /** Online by status, but their last check-in is older than `RUNNER_FRESH_MS`. */
  readonly stale: number;
  /** Short descriptions of the usable runners (browser, version, OS). */
  readonly describe: readonly string[];
}

/** `last_checkin` is stored as UTC `YYYY-MM-DD HH:mm:ss`. Unknown → not fresh. */
function fresh(checkin: string, now: number): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(checkin);
  if (m === null) return false;
  const [, y, mo, d, h, mi, s] = m.map(Number) as number[];
  const at = Date.UTC(y as number, (mo as number) - 1, d, h, mi, s);
  return now - at <= RUNNER_FRESH_MS;
}

/** Reads the online `sys_atf_agent` rows and counts the runners that can take a CI/CD run. */
export async function runnerState(ctx: ToolContext, now = Date.now()): Promise<RunnerState> {
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, 'sys_atf_agent', {
    query: 'status=online',
    fields: [
      'type',
      'is_cloud_runner',
      'last_checkin',
      'browser_name',
      'browser_version',
      'os_name',
    ],
    limit: 50,
  });
  let usable = 0;
  let manual = 0;
  let scheduled = 0;
  let cloud = 0;
  let stale = 0;
  const describe: string[] = [];
  for (const r of records) {
    const isCloud = text(r, 'is_cloud_runner') === 'true';
    const type = text(r, 'type');
    if (isCloud) cloud += 1;
    else if (type === 'scheduled') scheduled += 1;
    else manual += 1;
    if (!fresh(text(r, 'last_checkin'), now)) {
      stale += 1;
      continue;
    }
    if (isCloud || type === 'scheduled') {
      usable += 1;
      const browser = [text(r, 'browser_name'), text(r, 'browser_version')]
        .filter((v) => v !== '')
        .join(' ');
      const os = text(r, 'os_name');
      describe.push(
        `${isCloud ? 'cloud' : 'scheduled'}${browser === '' ? '' : ` ${browser}`}${os === '' ? '' : ` on ${os}`}`,
      );
    }
  }
  return { usable, manual, scheduled, cloud, stale, describe };
}
