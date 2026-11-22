/**
 * Reporting read tools (SPEC §8.12): report definitions (`sys_report`), `report_run` (numbers
 * through the Aggregate API) and the Performance Analytics scorecard.
 *
 * Confirmed on the PDI (2026-11-22): `sys_report` holds `title`, `table`, `type`, `filter`,
 * `field` (the group-by element), `aggregate` (COUNT/SUM/AVG/MIN/MAX), `sumfield`, `column`,
 * `row`, `source_type` (`table` for table reports), `report_source`, `field_list`,
 * `orderby_list`. Report filters carry `^GROUPBY<field>`, `^ORDERBY…` and a trailing `^EQ`, and
 * sometimes `javascript:` values; `report_run` strips the first three and refuses the rest.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { apiUrl } from '../../sn/urls.js';
import { condition, joinAnd, validateEncodedQuery } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID, TABLE_NAME, fieldName } from '../../validation/identifiers.js';
import { aggregate, getRecord, queryRecords, resultBase } from '../generic/index.js';
import { limitInput, offsetInput } from '../generic/common.js';

const REPORT_TABLE = 'sys_report';

const reportIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .describe('The report (sys_report) sys_id, from report_list.');

// ---------------------------------------------------------------------------
// report_list

export const reportList = defineTool({
  name: 'report_list',
  title: 'List reports',
  description:
    'Find reports (sys_report), A to Z by title: sys_id, title, table, type, aggregate, group-by field, published. text matches the title; table keeps reports on that table. Use report_get for the definition and report_run for numbers.',
  group: 'reporting',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words to find in the report title.'),
    table: z
      .string()
      .regex(TABLE_NAME, 'must be a table name such as incident')
      .optional()
      .describe('Only reports on this table, e.g. incident.'),
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: (args, ctx) => {
    const parts: string[] = [];
    if (args.text !== undefined && args.text.trim() !== '') {
      parts.push(condition('title', 'LIKE', args.text.trim()));
    }
    if (args.table !== undefined) parts.push(`table=${args.table}`);
    return queryRecords(ctx, {
      table: REPORT_TABLE,
      query: joinAnd(...parts),
      orderBy: { field: 'title' },
      fields: [
        'sys_id',
        'title',
        'table',
        'type',
        'aggregate',
        'field',
        'is_published',
        'sys_scope',
        'sys_updated_on',
      ],
      limit: args.limit,
      offset: args.offset,
    });
  },
});

// ---------------------------------------------------------------------------
// report_get

/** Report types `report_run` can compute (SPEC §8.12: list, bar and pie style). */
const RUNNABLE_TYPES: ReadonlySet<string> = new Set([
  'list',
  'bar',
  'horizontal_bar',
  'vertical_bar',
  'pie',
  'donut',
  'semi_donut',
  'single_score',
]);

const DEFINITION_FIELDS = [
  'sys_id',
  'title',
  'description',
  'table',
  'type',
  'filter',
  'field',
  'aggregate',
  'sumfield',
  'column',
  'row',
  'group',
  'others',
  'source_type',
  'report_source',
  'field_list',
  'orderby_list',
  'direction',
  'active',
  'is_published',
  'roles',
  'sys_scope',
  'sys_updated_on',
];

const str = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (v !== null && typeof v === 'object') {
    const value = (v as { value?: unknown }).value;
    return typeof value === 'string' ? value : '';
  }
  return '';
};

export const reportGet = defineTool({
  name: 'report_get',
  title: 'Get a report definition',
  description:
    'Get one report definition by sys_id: table, type, filter, group-by field, aggregate and sum field, columns, scope, published. Also says whether report_run can compute it (runnable) and, if not, why.',
  group: 'reporting',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, id: reportIdInput }),
  handler: async (args, ctx) => {
    const record = await getRecord(ctx, {
      table: REPORT_TABLE,
      sysId: args.id,
      fields: DEFINITION_FIELDS,
      fullFields: ['filter', 'description'],
    });
    const problem = unsupportedReason(record);
    return {
      ...resultBase(ctx),
      sysId: args.id,
      record,
      runnable: problem === undefined,
      ...(problem === undefined ? {} : { unsupportedReason: problem }),
    };
  },
});

function unsupportedReason(report: Record<string, unknown>): string | undefined {
  const type = str(report['type']);
  if (!RUNNABLE_TYPES.has(type)) {
    return `report type ${type === '' ? '(none)' : type} is not supported; supported: ${[...RUNNABLE_TYPES].join(', ')}`;
  }
  const source = str(report['source_type']);
  if (source !== '' && source !== 'table') {
    return `source type ${source} is not supported; only reports on a table are`;
  }
  if (str(report['report_source']) !== '') {
    return 'the report uses a report source, which is not supported';
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// report_run

/**
 * The encoded query a report's `filter` holds, without the report-only parts: `^GROUPBY…`,
 * `^ORDERBY…` and `^EQ`. What is left must pass the SPEC §10.2 validator, otherwise the
 * report is refused (`REPORT_FILTER_UNSUPPORTED`): switchboard never sends `javascript:`
 * outside the allow-list.
 */
export function reportFilterQuery(filter: string): string {
  const kept = filter
    .split('^')
    .filter((s) => s !== '' && s !== 'EQ' && !s.startsWith('GROUPBY') && !s.startsWith('ORDERBY'));
  const query = kept.join('^');
  try {
    return validateEncodedQuery(query, 'filter').query;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new SnError('REPORT_FILTER_UNSUPPORTED', 'The report filter cannot be run safely', {
        hint: error.message,
      });
    }
    throw error;
  }
}

/** A list or aggregate result without the envelope fields `report_run` puts in its own head. */
function withoutEnvelope(result: Record<string, unknown>): Record<string, unknown> {
  const rest = { ...result };
  delete rest['instance'];
  delete rest['environment'];
  delete rest['table'];
  return rest;
}

const AGGREGATE_BY_NAME = {
  SUM: 'sum',
  AVG: 'avg',
  MIN: 'min',
  MAX: 'max',
} as const;

export const reportRun = defineTool({
  name: 'report_run',
  title: 'Compute a report',
  description:
    'Compute the numbers of a list, bar, pie, donut or single-score report with the Aggregate API, using its table, filter, group-by and aggregate (count/sum/avg/min/max). List reports return rows. Other types give REPORT_UNSUPPORTED; filters with scripts give REPORT_FILTER_UNSUPPORTED.',
  group: 'reporting',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    id: reportIdInput,
    limit: limitInput,
  }),
  handler: async (args, ctx) => {
    const report = await getRecord(ctx, {
      table: REPORT_TABLE,
      sysId: args.id,
      fields: DEFINITION_FIELDS,
      displayValue: 'raw',
      fullFields: ['filter'],
    });
    const problem = unsupportedReason(report);
    if (problem !== undefined) {
      throw new SnError('REPORT_UNSUPPORTED', 'This report cannot be computed', { hint: problem });
    }
    const table = str(report['table']);
    const type = str(report['type']);
    const query = reportFilterQuery(str(report['filter']));
    const head = {
      ...resultBase(ctx),
      report: { sysId: args.id, title: str(report['title']), type, table },
      filter: query,
    };

    if (type === 'list') {
      const columns = str(report['field_list'])
        .split(',')
        .map((f) => f.trim())
        .filter((f) => f !== '');
      for (const c of columns) fieldName(c, 'field_list', { dotWalk: true });
      const rows = await queryRecords(ctx, {
        table,
        ...(query === '' ? {} : { query }),
        ...(columns.length === 0 ? {} : { fields: columns.slice(0, 30) }),
        includeTotal: true,
        limit: args.limit,
      });
      const rest = withoutEnvelope(rows);
      return { ...head, ...rest };
    }

    const groupBy = str(report['field']);
    const aggName = str(report['aggregate']).toUpperCase();
    const sumField = str(report['sumfield']);
    const statFields: Record<string, string[]> = {};
    if (aggName !== '' && aggName !== 'COUNT') {
      const kind = AGGREGATE_BY_NAME[aggName as keyof typeof AGGREGATE_BY_NAME];
      if (kind === undefined) {
        throw new SnError('REPORT_UNSUPPORTED', 'This report cannot be computed', {
          hint: `aggregate ${aggName} is not supported`,
        });
      }
      if (sumField === '') {
        throw new SnError('REPORT_UNSUPPORTED', 'This report cannot be computed', {
          hint: `aggregate ${aggName} needs a field but the report names none`,
        });
      }
      statFields[kind] = [sumField];
    }
    const result = await aggregate(ctx, {
      table,
      ...(query === '' ? {} : { query }),
      ...(groupBy === '' ? {} : { groupBy: [groupBy] }),
      count: true,
      ...statFields,
      ...(groupBy === ''
        ? {}
        : {
            orderBy: {
              by:
                Object.keys(statFields).length === 0
                  ? 'count'
                  : `${Object.keys(statFields)[0]}:${sumField}`,
              desc: true,
            },
          }),
      limit: args.limit,
    });
    const rest = withoutEnvelope(result);
    return {
      ...head,
      aggregate: aggName === '' ? 'COUNT' : aggName,
      ...(groupBy === '' ? {} : { groupBy }),
      ...(sumField === '' ? {} : { sumField }),
      ...rest,
    };
  },
});

// ---------------------------------------------------------------------------
// pa_scorecard_get

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_SCORECARDS = 50;

export const paScorecardGet = defineTool({
  name: 'pa_scorecard_get',
  title: 'Get a PA scorecard',
  description:
    'Performance Analytics scorecard for an indicator (sys_id): current value, change, and scores when a period (from/to, YYYY-MM-DD) is given. breakdown is a breakdown sys_id. Reports SN_API_UNAVAILABLE when Performance Analytics is not active.',
  group: 'reporting',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    indicator: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .describe('The indicator (pa_indicators) sys_id.'),
    breakdown: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .optional()
      .describe('Breakdown (pa_breakdowns) sys_id to split the scorecard by.'),
    period: z
      .object({
        from: z.string().max(10).optional().describe('First day, YYYY-MM-DD.'),
        to: z.string().max(10).optional().describe('Last day, YYYY-MM-DD.'),
      })
      .optional()
      .describe('Period to return scores for. Without it only the current value is returned.'),
  }),
  handler: async (args, ctx) => {
    for (const [k, v] of Object.entries(args.period ?? {})) {
      if (v !== undefined && !ISO_DATE.test(v)) {
        throw new ValidationError(`period.${k}`, 'must be a date like 2026-01-31');
      }
    }
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      apiUrl(client.origin, 'now/pa', ['scorecards'], {
        sysparm_uuid: args.indicator,
        sysparm_breakdown: args.breakdown,
        sysparm_include_scores: args.period === undefined ? undefined : true,
        sysparm_from: args.period?.from,
        sysparm_to: args.period?.to,
        sysparm_display: 'true',
      }),
      { kind: 'plugin' },
    );
    const result = res.body?.result;
    const list = Array.isArray(result) ? result : result === undefined ? [] : [result];
    return {
      ...resultBase(ctx),
      indicator: args.indicator,
      count: list.length,
      ...(list.length > MAX_SCORECARDS ? { truncated: true } : {}),
      ...(list.length === 0
        ? {
            note: 'No scorecard came back: Performance Analytics holds no scores for this indicator (or breakdown and period).',
          }
        : {}),
      scorecards: list.slice(0, MAX_SCORECARDS),
    };
  },
});
