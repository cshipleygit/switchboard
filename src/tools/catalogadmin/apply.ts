/**
 * Runs a build plan (SPEC §8.16 "Writes and results", §14): one Table API call per record, in the
 * plan's order, each followed by the §8.13 landing check. Not transactional: the first failure
 * stops the run and the error carries `completed`, `failed` and `notAttempted`. A write that timed
 * out is reported as `TIMEOUT_UNKNOWN_OUTCOME` and never retried (the client never retries
 * writes); re-running the build is the repair.
 */
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import type { SnRecord } from '../../sn/shape.js';
import { verifyLanding, type UpdateSetPlan } from '../../sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { SYS_ID } from '../../validation/identifiers.js';
import type { FieldMap } from '../../validation/fields.js';
import { listRecords } from '../../sn/paging.js';
import { composeValue, toStored, type Op } from './form.js';

const PARAMS = { sysparm_fields: 'sys_id', sysparm_exclude_reference_link: true };

export const opLabel = (op: Op): string => `${op.action} ${op.kind} ${op.name}`;

export interface ApplyResult {
  /** sys_ids by id key (the parent, created variables). */
  readonly ids: ReadonlyMap<string, string>;
  readonly completed: readonly string[];
  /** Landing checks that could not confirm the update set (`not_recorded`, `unverified`). */
  readonly landingUnconfirmed: ReadonlyArray<{ readonly record: string; readonly check: string }>;
}

function createdId(body: { result?: unknown } | null): string {
  const r = body?.result;
  const id =
    r !== null && typeof r === 'object' && !Array.isArray(r) ? (r as SnRecord)['sys_id'] : '';
  if (typeof id !== 'string' || !SYS_ID.test(id)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a record without a sys_id');
  }
  return id;
}

export async function applyOps(
  client: SnClient,
  ops: readonly Op[],
  plan: UpdateSetPlan,
  seed: ReadonlyMap<string, string>,
): Promise<ApplyResult> {
  const ids = new Map(seed);
  const completed: string[] = [];
  const unconfirmed: Array<{ record: string; check: string }> = [];
  for (const [i, op] of ops.entries()) {
    try {
      const fields: FieldMap = { ...(op.fields ?? {}) };
      for (const [field, key] of Object.entries(op.links ?? {})) {
        const id = ids.get(key);
        if (id === undefined) throw new Error(`plan bug: no id for ${key}`);
        fields[field] = id;
      }
      for (const [field, parts] of Object.entries(op.compose ?? {})) {
        const value = composeValue(parts, ids);
        if (value === undefined) throw new Error(`plan bug: an id for ${field} is missing`);
        fields[field] = value;
      }
      let sysId = op.sysId;
      if (op.action === 'create' && op.unlessExists !== undefined) {
        const query = op.unlessExists.map((f) => `${f}=${toStored(fields[f] ?? null)}`).join('^');
        const { records } = await listRecords(client, op.table, {
          query,
          fields: ['sys_id'],
          limit: 1,
        });
        if (records.length > 0) {
          completed.push(`${opLabel(op)} (already present)`);
          continue;
        }
      }
      if (op.action === 'create') {
        const res = await client.request<{ result?: unknown } | null>(
          'POST',
          tableUrl(client.origin, op.table, PARAMS),
          { body: { json: fields } },
        );
        sysId = createdId(res.body);
        if (op.produces !== undefined) ids.set(op.produces, sysId);
      } else if (op.action === 'update') {
        await client.request(
          'PATCH',
          tableRecordUrl(client.origin, op.table, op.sysId as string, PARAMS),
          { kind: 'record', body: { json: fields } },
        );
      } else {
        try {
          await client.request(
            'DELETE',
            tableRecordUrl(client.origin, op.table, op.sysId as string),
            { kind: 'record' },
          );
        } catch (err) {
          // Already gone (for example a choice deleted with its variable).
          if (!(err instanceof SnError && err.code === 'NOT_FOUND')) throw err;
          completed.push(opLabel(op));
          continue;
        }
      }
      const landing = await verifyLanding(client, op.table, sysId as string, plan);
      if (landing.updateSetCheck !== 'landed') {
        unconfirmed.push({ record: opLabel(op), check: landing.updateSetCheck });
      }
      completed.push(opLabel(op));
    } catch (err) {
      const failure =
        err instanceof SnError
          ? err
          : new SnError('INTERNAL_ERROR', 'switchboard hit an internal error', { cause: err });
      const written = failure.code === 'UPDATE_SET_MISMATCH';
      throw new SnError(failure.code, `The build stopped at ${opLabel(op)}: ${failure.message}`, {
        ...(failure.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
        ...(failure.snError === undefined ? {} : { snError: failure.snError }),
        hint:
          failure.code === 'TIMEOUT_UNKNOWN_OUTCOME'
            ? 'The write may or may not have happened. Re-run the same build (a dry run first) to see and finish what is left.'
            : 'Nothing was rolled back. Fix the cause and re-run the same build: it picks up where this run stopped.',
        data: {
          completed: written ? [...completed, opLabel(op)] : completed,
          failed: { item: opLabel(op), error: failure.toPayload() },
          notAttempted: ops.slice(i + 1).map(opLabel),
          ...(ids.has('parent') ? { sysId: ids.get('parent') } : {}),
        },
        cause: err,
      });
    }
  }
  return { ids, completed, landingUnconfirmed: unconfirmed };
}
