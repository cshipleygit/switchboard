/**
 * The search query shared by `incident_search` and `problem_search`: fixed field names (a query
 * on a field the table lacks is silently ignored by ServiceNow), labels resolved through
 * `sys_choice`, references through `sys_user` / `sys_user_group`.
 */
import type { ToolContext } from '../../server/define-tool.js';
import { resolveReference } from '../../sn/references.js';
import { servicesFor } from '../../sn/services.js';
import { condition, joinAnd, validateEncodedQuery } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { queryRecords } from '../generic/index.js';
import { GROUP_REFERENCE, USER_REFERENCE } from './common.js';

export interface TaskSearchArgs {
  readonly text?: string | undefined;
  readonly state?: string | undefined;
  readonly priority?: number | undefined;
  readonly assignedToMe?: boolean | undefined;
  readonly assignmentGroup?: string | undefined;
  readonly caller?: string | undefined;
  readonly openedAfter?: string | undefined;
  readonly active?: boolean | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
  readonly fields?: readonly string[] | undefined;
  readonly displayValue?: 'raw' | 'display' | 'both' | undefined;
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** Columns returned when the caller names none. */
const DEFAULT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  incident: [
    'sys_id',
    'number',
    'short_description',
    'state',
    'priority',
    'caller_id',
    'assigned_to',
    'assignment_group',
    'opened_at',
  ],
  problem: [
    'sys_id',
    'number',
    'short_description',
    'state',
    'priority',
    'assigned_to',
    'assignment_group',
    'opened_at',
  ],
};

/** Runs the search on `table` (`incident` or `problem`) and returns the SPEC §7.4 list result. */
export async function searchTasks(
  ctx: ToolContext,
  table: 'incident' | 'problem',
  args: TaskSearchArgs,
): Promise<Record<string, unknown>> {
  const client = await ctx.instance.client();
  const { choices } = servicesFor(client);

  // The text group comes first: its ^OR joins must only touch its own conditions.
  const parts: string[] = [];
  if (args.text !== undefined && args.text.trim() !== '') {
    const text = args.text.trim();
    parts.push(
      [
        condition('short_description', 'LIKE', text, 'text'),
        `OR${condition('description', 'LIKE', text, 'text')}`,
        `OR${condition('number', 'LIKE', text, 'text')}`,
      ].join('^'),
    );
  }
  parts.push(`active=${args.active === false ? 'false' : 'true'}`);
  if (args.state !== undefined) {
    parts.push(`state=${await choices.resolve(table, 'state', args.state)}`);
  }
  if (args.priority !== undefined) parts.push(`priority=${args.priority}`);
  if (args.assignedToMe === true) parts.push('assigned_to=javascript:gs.getUserID()');
  if (args.assignmentGroup !== undefined) {
    const group = await resolveReference(
      client,
      GROUP_REFERENCE,
      args.assignmentGroup,
      'assignmentGroup',
    );
    parts.push(`assignment_group=${group.sysId}`);
  }
  if (args.caller !== undefined) {
    const caller = await resolveReference(client, USER_REFERENCE, args.caller, 'caller');
    parts.push(`caller_id=${caller.sysId}`);
  }
  if (args.openedAfter !== undefined) {
    if (!ISO_DATE.test(args.openedAfter)) {
      throw new ValidationError('openedAfter', 'must be a date like 2026-01-31');
    }
    parts.push(`opened_at>=${args.openedAfter} 00:00:00`);
  }
  if (args.query !== undefined && args.query.trim() !== '') {
    const extra = validateEncodedQuery(args.query, 'query');
    if (extra.tokens.some((t) => t.kind === 'condition' && t.join === 'nq')) {
      throw new ValidationError('query', 'must not use ^NQ (it would drop the other filters)');
    }
    parts.push(extra.query);
  }

  return queryRecords(ctx, {
    table,
    query: joinAnd(...parts),
    orderBy: { field: 'opened_at', desc: true },
    fields: args.fields ?? DEFAULT_FIELDS[table] ?? [],
    limit: args.limit,
    offset: args.offset,
    displayValue: args.displayValue,
  });
}
