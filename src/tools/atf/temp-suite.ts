/**
 * Temporary suites for `atf_test_run` (SPEC §11.4 item 4): switchboard's scratch update set,
 * switching to it and back within one call, and cleaning up temporary suites after their run.
 *
 * Confirmed on the PDI (read-only, `npm run pdi:atf:cascade-probe`, 2026-11-30): deleting a suite
 * cascade-deletes its `sys_atf_test_suite_test` links; `sys_atf_test_suite_result.test_suite` has
 * no cascade rule, so suite results and their test results stay (test results keep `test` and
 * `test_name`).
 */
import type { ToolContext } from '../../server/define-tool.js';
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { readCurrentUser } from '../../sn/identity.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import {
  CURRENT_SET_PREFERENCE,
  SCOPE_SET_PREFERENCE_PREFIX,
  readUpdateSet,
  refOf,
  setCurrentUpdateSet,
  type UpdateSetInfo,
  type UpdateSetRef,
} from '../../sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { isTierActive } from '../../permissions/tiers.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { SUITE_TABLE, text } from './common.js';

export const TEMP_PREFIX = '[switchboard-tmp] ';
export const TEMP_MARKER = 'Created by switchboard atf_test_run; safe to delete.';
export const SCRATCH_SET_NAME = '[switchboard-tmp] ATF runs';
const SCRATCH_SET_DESCRIPTION =
  'Used by switchboard atf_test_run for temporary test suites, which it deletes after each run. Never commit this update set.';
const SUITE_RESULT_TABLE = 'sys_atf_test_suite_result';
/** Suite name field length; the prefix plus the test name are cut to fit. */
export const MAX_SUITE_NAME = 100;
/** A temporary suite with no run result is left alone for this long (the run may be queued). */
export const UNSTARTED_GRACE_MS = 60 * 60 * 1000;
export const MAX_SWEEP = 10;

/** Suite result statuses of a finished run (PDI choice list, 2026-11-23). */
const FINISHED = new Set([
  'success',
  'success_with_warnings',
  'failure',
  'error',
  'skipped',
  'canceled',
  'completed',
]);

export const isFinished = (status: string): boolean => FINISHED.has(status);

export function tempSuiteName(testName: string): string {
  const room = MAX_SUITE_NAME - TEMP_PREFIX.length;
  const name = testName.trim() === '' ? 'test' : testName.trim();
  return `${TEMP_PREFIX}${name.length > room ? `${name.slice(0, room - 1)}…` : name}`;
}

/** A suite switchboard made for `atf_test_run`: both the name prefix and the description marker. */
export function isTempSuite(name: string, description: string): boolean {
  return name.startsWith(TEMP_PREFIX) && description.trim() === TEMP_MARKER;
}

// ---------------------------------------------------------------------------
// The scratch update set

/** switchboard's in-progress scratch set in global, created on first use. */
async function scratchSet(client: SnClient): Promise<UpdateSetInfo> {
  const { records } = await listRecords(client, 'sys_update_set', {
    query: `name=${SCRATCH_SET_NAME}^state=in progress^application=global^ORDERBYsys_created_on`,
    fields: ['sys_id'],
    limit: 1,
  });
  const found = text(records[0], 'sys_id');
  if (SYS_ID.test(found)) return readUpdateSet(client, found);
  const res = await client.request<{ result?: unknown }>(
    'POST',
    tableUrl(client.origin, 'sys_update_set', { sysparm_fields: 'sys_id' }),
    {
      body: {
        json: {
          name: SCRATCH_SET_NAME,
          description: SCRATCH_SET_DESCRIPTION,
          application: 'global',
          state: 'in progress',
        },
      },
    },
  );
  const id = text(res.body?.result as SnRecord | undefined, 'sys_id');
  if (!SYS_ID.test(id)) {
    throw new SnError(
      'SN_UNAVAILABLE',
      'ServiceNow created the scratch update set without a sys_id',
    );
  }
  return readUpdateSet(client, id);
}

interface PrefRow {
  readonly sysId: string;
  readonly name: string;
  readonly value: string;
}

async function prefRows(client: SnClient, user: string, names: readonly string[]) {
  const { records } = await listRecords(client, 'sys_user_preference', {
    query: `user=${user}^name=${names.join('^ORname=')}`,
    fields: ['sys_id', 'name', 'value'],
    limit: 20,
  });
  return records
    .map((r): PrefRow => ({
      sysId: text(r, 'sys_id'),
      name: text(r, 'name'),
      value: text(r, 'value'),
    }))
    .filter((r) => SYS_ID.test(r.sysId));
}

/** Puts the preference rows back as they were: old values back, rows that didn't exist deleted. */
async function restorePrefs(
  client: SnClient,
  user: string,
  names: readonly string[],
  before: readonly PrefRow[],
): Promise<void> {
  const now = await prefRows(client, user, names);
  for (const row of now) {
    const old = before.find((b) => b.sysId === row.sysId);
    if (old === undefined) {
      await client.request(
        'DELETE',
        tableRecordUrl(client.origin, 'sys_user_preference', row.sysId),
        { kind: 'record' },
      );
    } else if (old.value !== row.value) {
      await client.request(
        'PATCH',
        tableRecordUrl(client.origin, 'sys_user_preference', row.sysId, {
          sysparm_fields: 'sys_id',
        }),
        { kind: 'record', body: { json: { value: old.value } } },
      );
    }
  }
}

/** One scratch-set section at a time per instance, so two calls never interleave their switches. */
const queues = new Map<string, Promise<unknown>>();

function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = queues.get(key) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  queues.set(
    key,
    next.catch(() => undefined),
  );
  return next;
}

export interface ScratchResult<T> {
  readonly value: T;
  readonly scratchSet: UpdateSetRef;
}

/**
 * Runs `fn` with switchboard's scratch set current, then switches the API identity back to the
 * set that was current before (SPEC §11.4 item 4.2). A failed switch back is an error naming both
 * sets, even when `fn` succeeded.
 */
export function withScratchUpdateSet<T>(
  client: SnClient,
  fn: (set: UpdateSetInfo) => Promise<T>,
): Promise<ScratchResult<T>> {
  return serialized(client.origin, async () => {
    const set = await scratchSet(client);
    const user = await readCurrentUser(client);
    const names = [
      CURRENT_SET_PREFERENCE,
      `${SCOPE_SET_PREFERENCE_PREFIX}${set.application.sysId}`,
    ];
    const before = await prefRows(client, user.sysId, names);
    const previousSet = before.find((r) => r.name === CURRENT_SET_PREFERENCE)?.value ?? '';

    let value: T | undefined;
    let failure: unknown;
    try {
      await setCurrentUpdateSet(client, set);
      value = await fn(set);
    } catch (err) {
      failure = err;
    }
    try {
      await restorePrefs(client, user.sysId, names, before);
    } catch (err) {
      const code = err instanceof SnError ? err.code : 'SN_UNAVAILABLE';
      throw new SnError(
        code,
        `Could not switch the current update set back from ${SCRATCH_SET_NAME} to ${
          previousSet === '' ? 'the one chosen before' : previousSet
        }`,
        {
          hint: 'Choose your update set again (update_set_set_current or the ServiceNow UI) before making other changes.',
          data: {
            scratchUpdateSet: refOf(set),
            previousUpdateSetId: previousSet === '' ? null : previousSet,
            ...(failure === undefined ? {} : { alsoFailed: String(failure) }),
          },
          cause: err,
        },
      );
    }
    if (failure !== undefined) throw failure;
    return { value: value as T, scratchSet: refOf(set) };
  });
}

// ---------------------------------------------------------------------------
// Cleanup

export type CleanupOutcome =
  | { readonly status: 'deleted'; readonly suiteId: string }
  | { readonly status: 'left'; readonly suiteId: string; readonly reason: string }
  | {
      readonly status: 'failed';
      readonly suiteId: string;
      readonly reason: string;
      readonly code: string;
    };

/** Why switchboard may not delete on this instance now, or undefined when it may. */
export function cleanupBlocked(ctx: ToolContext): string | undefined {
  if (!isTierActive(ctx.instance.tierState, 'atf')) {
    return 'the atf tier is off (or the server is read-only) on this instance';
  }
  if (ctx.instance.production) {
    return 'production instance: the next atf_test_run (which is confirmed) removes it';
  }
  return undefined;
}

async function deleteSuites(ctx: ToolContext, ids: readonly string[]): Promise<CleanupOutcome[]> {
  const client = await ctx.instance.client();
  const outcomes: CleanupOutcome[] = [];
  try {
    await withScratchUpdateSet(client, async () => {
      for (const id of ids) {
        try {
          // The links cascade-delete with the suite; run results are kept.
          await client.request('DELETE', tableRecordUrl(client.origin, SUITE_TABLE, id), {
            kind: 'record',
          });
          outcomes.push({ status: 'deleted', suiteId: id });
        } catch (err) {
          if (err instanceof SnError && err.code === 'NOT_FOUND') {
            outcomes.push({ status: 'deleted', suiteId: id });
          } else if (err instanceof SnError) {
            outcomes.push({ status: 'failed', suiteId: id, reason: err.message, code: err.code });
          } else {
            throw err;
          }
        }
      }
    });
  } catch (err) {
    if (!(err instanceof SnError)) throw err;
    const done = new Set(outcomes.map((o) => o.suiteId));
    for (const id of ids) {
      if (!done.has(id)) {
        outcomes.push({ status: 'failed', suiteId: id, reason: err.message, code: err.code });
      }
    }
  }
  return outcomes;
}

/** The temporary suite of one finished run, from `atf_run_results` (SPEC §11.4 item 4.4a). */
export async function cleanupAfterResults(
  ctx: ToolContext,
  resultId: string,
): Promise<CleanupOutcome | undefined> {
  const client = await ctx.instance.client();
  const res = await client.get<{ result?: unknown }>(
    tableRecordUrl(client.origin, SUITE_RESULT_TABLE, resultId, {
      sysparm_fields: 'status,test_suite,test_suite.name,test_suite.description',
      sysparm_exclude_reference_link: true,
    }),
    { kind: 'record' },
  );
  const row = res.body?.result as SnRecord | undefined;
  const suiteId = text(row, 'test_suite');
  if (!SYS_ID.test(suiteId)) return undefined;
  if (!isTempSuite(text(row, 'test_suite.name'), text(row, 'test_suite.description'))) {
    return undefined;
  }
  if (!isFinished(text(row, 'status'))) {
    return { status: 'left', suiteId, reason: 'the run has not finished' };
  }
  const blocked = cleanupBlocked(ctx);
  if (blocked !== undefined) return { status: 'left', suiteId, reason: blocked };
  const [outcome] = await deleteSuites(ctx, [suiteId]);
  return outcome;
}

/** Parses a Table API date-time (`YYYY-MM-DD HH:mm:ss`, UTC). */
function utcMillis(value: string): number | undefined {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (m === null) return undefined;
  return Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!);
}

export interface SweepReport {
  readonly deleted: number;
  readonly left: number;
  readonly failed: number;
}

/**
 * Deletes finished temporary suites from earlier runs, at most `MAX_SWEEP` (SPEC §11.4 item
 * 4.4b). A suite with no run result yet is kept for an hour (its run may be queued).
 */
export async function sweepTempSuites(
  ctx: ToolContext,
  now = Date.now(),
): Promise<SweepReport | undefined> {
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, SUITE_TABLE, {
    query: `nameSTARTSWITH${TEMP_PREFIX.trim()}^ORDERBYsys_created_on`,
    fields: ['sys_id', 'name', 'description', 'sys_created_on'],
    limit: MAX_SWEEP * 3,
  });
  const candidates = records.filter(
    (r) => SYS_ID.test(text(r, 'sys_id')) && isTempSuite(text(r, 'name'), text(r, 'description')),
  );
  if (candidates.length === 0) return undefined;
  const ready: string[] = [];
  let left = 0;
  for (const suite of candidates) {
    if (ready.length === MAX_SWEEP) break;
    const id = text(suite, 'sys_id');
    const latest = await listRecords(client, SUITE_RESULT_TABLE, {
      query: `test_suite=${id}^ORDERBYDESCsys_created_on`,
      fields: ['status'],
      limit: 1,
    });
    const status = text(latest.records[0], 'status');
    const created = utcMillis(text(suite, 'sys_created_on'));
    const stale =
      latest.records.length === 0 && created !== undefined && now - created > UNSTARTED_GRACE_MS;
    if ((latest.records.length > 0 && isFinished(status)) || stale) ready.push(id);
    else left++;
  }
  const outcomes = ready.length === 0 ? [] : await deleteSuites(ctx, ready);
  return {
    deleted: outcomes.filter((o) => o.status === 'deleted').length,
    left,
    failed: outcomes.filter((o) => o.status === 'failed').length,
  };
}
