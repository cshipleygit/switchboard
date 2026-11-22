/**
 * `journal_list` (SPEC §8.2) and `readJournal`, which domain tools call (e.g. `incident_get`
 * wants the last 20 entries, `problem_get` the journal).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { listRecords } from '../../sn/paging.js';
import { shapeRecord } from '../../sn/shape.js';
import { sysId, tableName } from '../../validation/identifiers.js';
import {
  fitList,
  limitInput,
  limitsOf,
  offsetInput,
  resolveLimit,
  resultBase,
  sysIdInput,
  tableInput,
} from './common.js';

export type JournalType = 'comments' | 'work_notes' | 'all';

export interface JournalEntry {
  readonly type: 'comments' | 'work_notes' | string;
  readonly value: string;
  readonly createdBy: string;
  readonly createdOn: string;
}

export interface JournalPage {
  readonly entries: JournalEntry[];
  readonly total: number | undefined;
  readonly nextOffset: number | undefined;
}

export interface ReadJournalParams {
  readonly table: string;
  readonly sysId: string;
  /** Default `all` (comments and work notes). */
  readonly type?: JournalType | undefined;
  /** Default: the configured default limit; capped at maxRecords. */
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

/**
 * Reads a record's journal entries from `sys_journal_field`, newest first. Entry text is cut at
 * `limits.maxFieldChars`. Not fitted to the result size: the caller does that.
 */
export async function readJournal(
  ctx: ToolContext,
  params: ReadJournalParams,
): Promise<JournalPage> {
  const table = tableName(params.table);
  const id = sysId(params.sysId, 'sysId');
  const elements =
    params.type === 'comments' || params.type === 'work_notes'
      ? params.type
      : 'comments,work_notes';
  const client = await ctx.instance.client();
  const { records, total, nextOffset } = await listRecords(client, 'sys_journal_field', {
    query: `name=${table}^element_id=${id}^elementIN${elements}^ORDERBYDESCsys_created_on`,
    fields: ['element', 'value', 'sys_created_by', 'sys_created_on'],
    limit: resolveLimit(ctx, params.limit),
    offset: params.offset ?? 0,
  });
  const shape = { maxFieldChars: limitsOf(ctx).maxFieldChars };
  const entries = records.map((r) => {
    const s = shapeRecord(r, shape);
    return {
      type: String(s['element'] ?? ''),
      value: String(s['value'] ?? ''),
      createdBy: String(s['sys_created_by'] ?? ''),
      createdOn: String(s['sys_created_on'] ?? ''),
    };
  });
  return { entries, total, nextOffset };
}

export const journalList = defineTool({
  name: 'journal_list',
  title: 'List comments and work notes',
  description:
    'List the comments (customer-visible) and work notes (internal) of a record, newest first. Reads sys_journal_field, so a record with no entries returns an empty list. Use the table the record itself is in (e.g. incident, not its parent task).',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    sysId: sysIdInput,
    type: z
      .enum(['comments', 'work_notes', 'all'])
      .optional()
      .describe('Which entries: comments, work_notes or all (default).'),
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: async (args, ctx) => {
    const offset = args.offset ?? 0;
    const page = await readJournal(ctx, args);
    const envelope = { ...resultBase(ctx), table: args.table, sysId: args.sysId };
    const fitted = fitList(
      ctx,
      page.entries as unknown as Record<string, unknown>[],
      envelope,
      offset,
      page.nextOffset,
    );
    return {
      ...envelope,
      count: fitted.records.length,
      ...(page.total === undefined ? {} : { total: page.total }),
      ...(fitted.truncated ? { truncated: true } : {}),
      ...(fitted.nextOffset === undefined ? {} : { nextOffset: fitted.nextOffset }),
      entries: fitted.records,
    };
  },
});
