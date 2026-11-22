/** Helpers for the SN-CHG (`/api/sn_chg_rest`) change tools (SPEC §8.5). */
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { apiUrl, type QueryParams } from '../../sn/urls.js';
import type { FieldMap } from '../../validation/fields.js';
import { secretFields, shapeOptions } from '../generic/index.js';

/** SPEC §8.5 "Required roles": reading and writing through SN-CHG (`admin` always counts). */
export const CHANGE_READ_ROLES = ['itil', 'sn_change_read', 'change_manager'] as const;
export const CHANGE_WRITE_ROLES = ['itil', 'change_manager'] as const;

/** Fields that identify a change in a write result when the API returns a full record. */
export const CHANGE_TABLE = 'change_request';

/**
 * Calls one SN-CHG path (`segments` after `/api/sn_chg_rest`) and returns the `result` member,
 * shaped: record objects are truncated and password fields redacted. A timeout on a write comes
 * back as `TIMEOUT_UNKNOWN_OUTCOME`; the client never retries it.
 */
export async function chgCall(
  ctx: ToolContext,
  method: 'GET' | 'POST' | 'PATCH',
  segments: readonly string[],
  options: { readonly params?: QueryParams; readonly body?: FieldMap } = {},
): Promise<unknown> {
  const client = await ctx.instance.client();
  const url = apiUrl(client.origin, 'sn_chg_rest', segments, options.params);
  const res = await client.request<{ result?: unknown }>(method, url, {
    kind: method === 'GET' || method === 'PATCH' ? 'record' : 'collection',
    ...(method === 'GET' ? {} : { body: { json: options.body ?? {} } }),
  });
  const result = res.body?.result;
  if (result === undefined) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: res.status,
    });
  }
  const redact = await secretFields(ctx, CHANGE_TABLE);
  const options2 = shapeOptions(ctx, redact);
  const one = (v: unknown): unknown =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? shapeRecord(v as SnRecord, options2)
      : v;
  return Array.isArray(result) ? result.map(one) : one(result);
}
