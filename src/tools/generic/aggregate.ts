/**
 * `table_aggregate` (SPEC §8.2): counts and statistics through the Aggregate API.
 *
 * Confirmed on the PDI (2026-11-22): `sysparm_orderby` has no effect there, so `orderBy` sorts
 * the returned groups in switchboard. `sysparm_having` takes four `^`-separated parts
 * (`aggregate^field^operator^value`, e.g. `count^*^>^10`).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { statsUrl } from '../../sn/urls.js';
import { servicesFor } from '../../sn/services.js';
import { validateEncodedQuery } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { fieldList, tableName } from '../../validation/identifiers.js';
import { fitList, limitsOf, resultBase, tableInput, unexpectedShape } from './common.js';

const AGGREGATES = ['avg', 'sum', 'min', 'max'] as const;
type Aggregate = (typeof AGGREGATES)[number];

const HAVING =
  /^(count|avg|sum|min|max)\^(\*|[a-z_][a-z0-9_]{0,79})\^(>=|<=|!=|>|<|=)\^-?\d{1,15}(\.\d{1,6})?$/;
const ORDER_BY = /^(count|(avg|sum|min|max):[a-z_][a-z0-9_]{0,79}|[a-z_][a-z0-9_]{0,79})$/;

/** A statistic as ServiceNow returns it: numeric text becomes a number, empty text null. */
function statValue(raw: unknown): unknown {
  if (raw === '' || raw === null || raw === undefined) return null;
  if (typeof raw !== 'string') return raw;
  const n = Number(raw);
  return Number.isFinite(n) && raw.trim() !== '' ? n : raw;
}

interface RawStats {
  readonly count?: unknown;
  readonly [key: string]: unknown;
}

function shapeStats(raw: unknown): Record<string, unknown> {
  const stats = (raw ?? {}) as RawStats;
  const out: Record<string, unknown> = {};
  if (stats.count !== undefined) out['count'] = statValue(stats.count);
  for (const agg of AGGREGATES) {
    const byField = stats[agg];
    if (byField === null || typeof byField !== 'object') continue;
    out[agg] = Object.fromEntries(
      Object.entries(byField as Record<string, unknown>).map(([f, v]) => [f, statValue(v)]),
    );
  }
  return out;
}

interface RawGroup {
  readonly stats?: unknown;
  readonly groupby_fields?: unknown;
}

function groupOf(raw: RawGroup): Record<string, unknown> {
  const group: Record<string, unknown> = {};
  if (Array.isArray(raw.groupby_fields)) {
    for (const entry of raw.groupby_fields as Array<{ field?: unknown; value?: unknown }>) {
      if (typeof entry.field === 'string') group[entry.field] = entry.value ?? null;
    }
  }
  return group;
}

/** The sort key for `orderBy.by`: a statistic of the group, or a group-by value. */
function sortKey(
  entry: { group: Record<string, unknown>; stats: Record<string, unknown> },
  by: string,
): unknown {
  if (by === 'count') return entry.stats['count'];
  const [agg, field] = by.split(':') as [string, string | undefined];
  if (field !== undefined) {
    return (entry.stats[agg] as Record<string, unknown> | undefined)?.[field];
  }
  return entry.group[by];
}

function compareKeys(a: unknown, b: unknown): number {
  const na = typeof a === 'number' ? a : Number(a);
  const nb = typeof b === 'number' ? b : Number(b);
  if (
    a !== null &&
    b !== null &&
    a !== '' &&
    b !== '' &&
    Number.isFinite(na) &&
    Number.isFinite(nb)
  ) {
    return na - nb;
  }
  return String(a ?? '').localeCompare(String(b ?? ''));
}

export interface AggregateParams {
  readonly table: string;
  readonly query?: string | undefined;
  readonly groupBy?: readonly string[] | undefined;
  readonly count?: boolean | undefined;
  readonly avg?: readonly string[] | undefined;
  readonly sum?: readonly string[] | undefined;
  readonly min?: readonly string[] | undefined;
  readonly max?: readonly string[] | undefined;
  readonly having?: string | undefined;
  readonly orderBy?: { readonly by: string; readonly desc?: boolean | undefined } | undefined;
  readonly limit?: number | undefined;
}

export async function aggregate(
  ctx: ToolContext,
  params: AggregateParams,
): Promise<Record<string, unknown>> {
  const table = tableName(params.table);
  const query = params.query === undefined ? undefined : validateEncodedQuery(params.query).query;
  const groupBy = fieldList([...(params.groupBy ?? [])], 'groupBy', 3);
  const lists = Object.fromEntries(
    AGGREGATES.map((a) => [a, fieldList([...(params[a] ?? [])], a, 20)]),
  ) as Record<Aggregate, string[]>;
  const wantCount = params.count ?? true;
  if (!wantCount && AGGREGATES.every((a) => lists[a].length === 0)) {
    throw new ValidationError('count', 'ask for count or at least one of avg, sum, min, max');
  }
  if (params.having !== undefined && !HAVING.test(params.having)) {
    throw new ValidationError(
      'having',
      'must look like aggregate^field^operator^value, e.g. count^*^>^10 or avg^priority^>=^2',
    );
  }
  if (params.orderBy !== undefined && !ORDER_BY.test(params.orderBy.by)) {
    throw new ValidationError(
      'orderBy.by',
      'must be count, avg:<field>, sum:<field>, min:<field>, max:<field> or a groupBy field',
    );
  }

  // Never group by, or take statistics of, a password field.
  const client = await ctx.instance.client();
  const passwords = await servicesFor(client).classifier.passwordFields(table);
  const used = [...groupBy, ...AGGREGATES.flatMap((a) => lists[a])];
  const forbidden = used.find((f) => passwords.has(f));
  if (forbidden !== undefined) {
    throw new ValidationError('fields', `${forbidden} is a password field`, 'FIELD_FORBIDDEN');
  }

  const join = (list: string[]): string | undefined =>
    list.length === 0 ? undefined : list.join(',');
  const url = statsUrl(client.origin, table, {
    sysparm_query: query === undefined || query === '' ? undefined : query,
    sysparm_count: wantCount ? true : undefined,
    sysparm_group_by: join(groupBy),
    sysparm_avg_fields: join(lists.avg),
    sysparm_sum_fields: join(lists.sum),
    sysparm_min_fields: join(lists.min),
    sysparm_max_fields: join(lists.max),
    sysparm_having: params.having,
  });
  const res = await client.get<{ result?: unknown }>(url);
  const result = res.body?.result;
  if (result === null || typeof result !== 'object') throw unexpectedShape(res.status);
  const base = { ...resultBase(ctx), table };

  if (groupBy.length === 0) {
    const first = (Array.isArray(result) ? result[0] : result) as RawGroup | undefined;
    return { ...base, stats: shapeStats(first?.stats) };
  }
  if (!Array.isArray(result)) throw unexpectedShape(res.status);

  let groups = (result as RawGroup[]).map((g) => ({
    group: groupOf(g),
    stats: shapeStats(g.stats),
  }));
  if (params.orderBy !== undefined) {
    const { by, desc } = params.orderBy;
    const sign = desc === true ? -1 : 1;
    groups = groups.sort((a, b) => sign * compareKeys(sortKey(a, by), sortKey(b, by)));
  }
  const total = groups.length;
  const cap = Math.min(params.limit ?? limitsOf(ctx).maxRecords, limitsOf(ctx).maxRecords);
  const capped = groups.slice(0, cap);
  const envelope = { ...base, groupCount: total };
  const fitted = fitList(ctx, capped, envelope, 0, undefined);
  return {
    ...envelope,
    ...(fitted.records.length < total ? { truncated: true } : {}),
    groups: fitted.records,
  };
}

export const tableAggregate = defineTool({
  name: 'table_aggregate',
  title: 'Aggregate table data',
  description:
    'Count, average, sum, min or max over a table, optionally grouped by up to 3 fields. Faster and smaller than fetching records. having looks like count^*^>^10. Groups are sorted by orderBy (e.g. count) here, not by ServiceNow. A misspelt field in the query may be ignored by ServiceNow, so check the results.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    query: z.string().max(4000).optional().describe('Encoded query that selects the records.'),
    groupBy: z
      .array(z.string().max(160))
      .max(3)
      .optional()
      .describe('Up to 3 fields to group by, e.g. ["priority", "assignment_group"].'),
    count: z.boolean().optional().describe('Include the record count. Default true.'),
    avg: z.array(z.string().max(160)).max(20).optional().describe('Numeric fields to average.'),
    sum: z.array(z.string().max(160)).max(20).optional().describe('Numeric fields to add up.'),
    min: z.array(z.string().max(160)).max(20).optional().describe('Fields to take the minimum of.'),
    max: z.array(z.string().max(160)).max(20).optional().describe('Fields to take the maximum of.'),
    having: z
      .string()
      .max(120)
      .optional()
      .describe('Filter on groups: aggregate^field^operator^value, e.g. count^*^>^10.'),
    orderBy: z
      .object({
        by: z
          .string()
          .max(100)
          .describe(
            'count, avg:<field>, sum:<field>, min:<field>, max:<field> or a groupBy field.',
          ),
        desc: z.boolean().optional().describe('Sort descending. Default false.'),
      })
      .optional()
      .describe('Sort order of the groups.'),
    limit: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('Maximum groups to return. Default and cap: the configured maxRecords.'),
  }),
  handler: (args, ctx) => aggregate(ctx, args),
});
