/**
 * `table_query` and `table_get` (SPEC §8.2), plus the exported functions domain tools call:
 * `queryRecords` (a shaped, size-fitted list) and `getRecord` (one shaped record).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { displayValueParam, listRecords, type DisplayValueMode } from '../../sn/paging.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { tableRecordUrl } from '../../sn/urls.js';
import { fieldName, fieldList, sysId, tableName } from '../../validation/identifiers.js';
import {
  displayMode,
  displayValueInput,
  fieldsInput,
  fitList,
  limitInput,
  offsetInput,
  resolveLimit,
  resultBase,
  secretFields,
  shapeOptions,
  sysIdInput,
  tableInput,
  unexpectedShape,
  validFields,
} from './common.js';

export interface QueryRecordsParams {
  readonly table: string;
  /** Encoded query (validated). */
  readonly query?: string | undefined;
  readonly orderBy?: { readonly field: string; readonly desc?: boolean | undefined } | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly displayValue?: DisplayValueMode | undefined;
  readonly includeTotal?: boolean | undefined;
  /** Fields exempt from truncation. */
  readonly fullFields?: readonly string[] | undefined;
}

/**
 * Runs a validated Table API query and returns the SPEC §7.4 list result:
 * `{ instance, environment, table, count, total?, truncated?, nextOffset?, records }`.
 * Password fields are redacted, long strings cut, and the list fitted to `maxResultBytes`.
 */
export async function queryRecords(
  ctx: ToolContext,
  params: QueryRecordsParams,
): Promise<Record<string, unknown>> {
  const table = tableName(params.table);
  const client = await ctx.instance.client();
  const limit = resolveLimit(ctx, params.limit);
  const offset = params.offset ?? 0;
  const fields = validFields(params.fields);

  let query = params.query ?? '';
  if (params.orderBy !== undefined) {
    const field = fieldName(params.orderBy.field, 'orderBy.field', { dotWalk: true });
    const clause = `${params.orderBy.desc === true ? 'ORDERBYDESC' : 'ORDERBY'}${field}`;
    query = query === '' ? clause : `${query}^${clause}`;
  }

  const redact = await secretFields(ctx, table, fields);
  const list = await listRecords(client, table, {
    ...(query === '' ? {} : { query }),
    ...(fields === undefined ? {} : { fields }),
    limit,
    offset,
    displayValue: displayMode(params.displayValue),
  });
  const shape = shapeOptions(ctx, redact, params.fullFields);
  const shaped = list.records.map((r) => shapeRecord(r, shape));

  const envelope = {
    ...resultBase(ctx),
    table,
    count: shaped.length,
    ...(params.includeTotal === true && list.total !== undefined ? { total: list.total } : {}),
  };
  const fitted = fitList(ctx, shaped, envelope, offset, list.nextOffset);
  return {
    ...envelope,
    count: fitted.records.length,
    ...(fitted.truncated ? { truncated: true } : {}),
    ...(fitted.nextOffset === undefined ? {} : { nextOffset: fitted.nextOffset }),
    records: fitted.records,
  };
}

export interface GetRecordParams {
  readonly table: string;
  readonly sysId: string;
  readonly fields?: readonly string[] | undefined;
  readonly displayValue?: DisplayValueMode | undefined;
  readonly fullFields?: readonly string[] | undefined;
}

/** Reads one record by sys_id and shapes it. `NOT_FOUND` when there is none. */
export async function getRecord(ctx: ToolContext, params: GetRecordParams): Promise<SnRecord> {
  const table = tableName(params.table);
  const id = sysId(params.sysId, 'sysId');
  const fields = validFields(params.fields);
  const full =
    params.fullFields === undefined ? undefined : fieldList([...params.fullFields], 'fullFields');
  const client = await ctx.instance.client();
  const redact = await secretFields(ctx, table, fields);

  const url = tableRecordUrl(client.origin, table, id, {
    sysparm_fields: fields === undefined || fields.length === 0 ? undefined : fields.join(','),
    sysparm_display_value: displayValueParam(displayMode(params.displayValue)),
    sysparm_exclude_reference_link: true,
  });
  const res = await client.get<{ result?: unknown }>(url, { kind: 'record' });
  const record = res.body?.result;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw unexpectedShape(res.status);
  }
  return shapeRecord(record as SnRecord, shapeOptions(ctx, redact, full));
}

export const tableQuery = defineTool({
  name: 'table_query',
  title: 'Query a table',
  description:
    'Query any table with an encoded query (e.g. active=true^priority=1). Returns records, paged with limit/offset; nextOffset says where to continue. Pass fields to keep results small. Password fields are redacted. A misspelt field in the query may be ignored by ServiceNow, so check the results.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    query: z
      .string()
      .max(4000)
      .optional()
      .describe('Encoded query, e.g. active=true^priority<=2. Omit for all records.'),
    orderBy: z
      .object({
        field: z.string().max(160).describe('Field to sort by.'),
        desc: z.boolean().optional().describe('Sort descending. Default false.'),
      })
      .optional()
      .describe('Sort order.'),
    includeTotal: z
      .boolean()
      .optional()
      .describe('Include the total number of matching records (total) in the result.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: (args, ctx) =>
    queryRecords(ctx, {
      table: args.table,
      query: args.query,
      orderBy: args.orderBy,
      includeTotal: args.includeTotal,
      limit: args.limit,
      offset: args.offset,
      fields: args.fields,
      displayValue: args.displayValue,
    }),
});

export const tableGet = defineTool({
  name: 'table_get',
  title: 'Get a record',
  description:
    'Get one record by table and sys_id. Long text fields are cut at the configured length; name them in fullFields to read them whole (e.g. script). Password fields are redacted. Use record_lookup first if you only have a number or name.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    sysId: sysIdInput,
    fields: fieldsInput,
    fullFields: z
      .array(z.string().max(160))
      .max(20)
      .optional()
      .describe('Fields to return without truncation, e.g. ["script"].'),
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const record = await getRecord(ctx, args);
    return { ...resultBase(ctx), table: args.table, sysId: args.sysId, record };
  },
});
