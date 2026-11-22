/**
 * Table API list parameters and paging (SPEC §7.2).
 */
import { validateEncodedQuery } from '../validation/encoded-query.js';
import { fieldList, tableName } from '../validation/identifiers.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import type { SnRecord } from './shape.js';
import { tableUrl, type QueryParams } from './urls.js';

export type DisplayValueMode = 'raw' | 'display' | 'both';

const DISPLAY_VALUE: Record<DisplayValueMode, string> = {
  raw: 'false',
  display: 'true',
  both: 'all',
};

export interface ListParams {
  readonly query?: string;
  readonly fields?: readonly string[];
  readonly limit: number;
  readonly offset?: number;
  readonly displayValue?: DisplayValueMode;
}

/** The `sysparm_display_value` value for a mode (SPEC §7.2). */
export function displayValueParam(mode: DisplayValueMode): string {
  return DISPLAY_VALUE[mode];
}

/** Builds validated `sysparm_*` parameters for a Table API list call. */
export function tableListParams(params: ListParams): QueryParams {
  const query = params.query === undefined ? undefined : validateEncodedQuery(params.query).query;
  const fields = params.fields === undefined ? undefined : fieldList(params.fields);
  if (!Number.isInteger(params.limit) || params.limit < 1)
    throw new Error('limit must be a positive integer');
  const offset = params.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0)
    throw new Error('offset must be a non-negative integer');
  return {
    sysparm_query: query === '' ? undefined : query,
    sysparm_fields: fields === undefined || fields.length === 0 ? undefined : fields.join(','),
    sysparm_limit: params.limit,
    sysparm_offset: offset === 0 ? undefined : offset,
    sysparm_display_value: DISPLAY_VALUE[params.displayValue ?? 'raw'],
    sysparm_exclude_reference_link: true,
  };
}

/** Clamps a requested limit to `[1, maxRecords]`, using `defaultLimit` when absent. */
export function clampLimit(
  limit: number | undefined,
  defaultLimit: number,
  maxRecords: number,
): number {
  const l = limit ?? defaultLimit;
  return Math.max(1, Math.min(Math.trunc(l), maxRecords));
}

/** Reads `X-Total-Count`, if present and numeric. */
export function parseTotalCount(headers: Readonly<Record<string, string>>): number | undefined {
  const raw = headers['x-total-count'];
  if (raw === undefined || !/^\d+$/.test(raw.trim())) return undefined;
  return Number(raw.trim());
}

/**
 * The offset of the next page, or undefined when there is none. With a known total, more
 * remain while `offset + returned < total`; without one, a full page suggests more.
 */
export function nextOffset(
  offset: number,
  returned: number,
  limit: number,
  total: number | undefined,
): number | undefined {
  const next = offset + returned;
  if (total !== undefined) return next < total ? next : undefined;
  return returned >= limit && returned > 0 ? next : undefined;
}

export interface ListResult {
  readonly records: SnRecord[];
  readonly total: number | undefined;
  readonly nextOffset: number | undefined;
}

/** Runs a validated Table API list call and reads the paging headers. */
export async function listRecords(
  client: SnClient,
  table: string,
  params: ListParams,
): Promise<ListResult> {
  const url = tableUrl(client.origin, tableName(table), tableListParams(params));
  const res = await client.get<{ result?: unknown }>(url);
  const result = res.body?.result;
  if (!Array.isArray(result)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: res.status,
    });
  }
  const records = result as SnRecord[];
  const total = parseTotalCount(res.headers);
  return {
    records,
    total,
    nextOffset: nextOffset(params.offset ?? 0, records.length, params.limit, total),
  };
}
