/**
 * POST or PATCH one Table API record and shape the answer, for domain tools whose table is not a
 * task table (approvals, knowledge). Like `writeRecord` in `common.ts`, but the caller names the
 * result fields. A timeout comes back as `TIMEOUT_UNKNOWN_OUTCOME`; the client never retries it.
 */
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import type { FieldMap } from '../../validation/fields.js';
import { tableName } from '../../validation/identifiers.js';
import { secretFields, shapeOptions } from '../generic/index.js';

export async function writeTableRecord(
  ctx: ToolContext,
  table: string,
  sysId: string | undefined,
  body: FieldMap,
  resultFields: readonly string[],
): Promise<SnRecord> {
  const t = tableName(table);
  const client = await ctx.instance.client();
  const params = {
    sysparm_fields: resultFields.join(','),
    sysparm_display_value: 'all',
    sysparm_exclude_reference_link: true,
  };
  const res =
    sysId === undefined
      ? await client.request<{ result?: unknown }>('POST', tableUrl(client.origin, t, params), {
          kind: 'collection',
          body: { json: body },
        })
      : await client.request<{ result?: unknown }>(
          'PATCH',
          tableRecordUrl(client.origin, t, sysId, params),
          { kind: 'record', body: { json: body } },
        );
  const record = res.body?.result;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: res.status,
    });
  }
  const redact = await secretFields(ctx, t);
  return shapeRecord(record as SnRecord, shapeOptions(ctx, redact));
}

/** Names the first thing that is missing when a write has nothing to send. */
export function nothingToUpdate(): SnError {
  return new SnError('VALIDATION_ERROR', 'Nothing to update: pass at least one field', {
    data: { argument: 'arguments' },
  });
}
