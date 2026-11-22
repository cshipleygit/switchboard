/** `change_search`, `change_get`, `change_next_states`, `change_templates_list`, `change_conflict_status` (SPEC §8.5). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { servicesFor } from '../../sn/services.js';
import { resolveReference } from '../../sn/references.js';
import { condition, joinAnd, validateEncodedQuery } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { getRecord, queryRecords, resultBase } from '../generic/index.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { GROUP_REFERENCE, idInput, resolveRecordId } from '../itsm/common.js';
import { CHANGE_READ_ROLES, CHANGE_TABLE, chgCall } from './common.js';

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const DEFAULT_FIELDS = [
  'sys_id',
  'number',
  'short_description',
  'type',
  'state',
  'priority',
  'risk',
  'assignment_group',
  'start_date',
  'end_date',
];

export const changeSearch = defineTool({
  name: 'change_search',
  title: 'Search change requests',
  description:
    'Find change requests, newest first. type is normal, standard or emergency; state is a label (e.g. "Scheduled"); assignmentGroup is a name or sys_id; plannedAfter is YYYY-MM-DD. text matches short description or number. query adds an encoded query (ANDed).',
  group: 'change',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the short description or number.'),
    type: z.enum(['normal', 'standard', 'emergency']).optional().describe('Change type.'),
    state: z
      .string()
      .max(80)
      .optional()
      .describe('State label, e.g. "Scheduled". See choice_list.'),
    assignmentGroup: z.string().max(200).optional().describe('Group name or sys_id.'),
    plannedAfter: z
      .string()
      .max(10)
      .optional()
      .describe('Only changes with a planned start on or after this date (YYYY-MM-DD).'),
    query: z.string().max(4000).optional().describe('Extra encoded query, ANDed with the rest.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { choices } = servicesFor(client);
    const parts: string[] = [];
    if (args.text !== undefined && args.text.trim() !== '') {
      const text = args.text.trim();
      parts.push(
        [
          condition('short_description', 'LIKE', text, 'text'),
          `OR${condition('number', 'LIKE', text, 'text')}`,
        ].join('^'),
      );
    }
    if (args.type !== undefined) parts.push(`type=${args.type}`);
    if (args.state !== undefined) {
      parts.push(`state=${await choices.resolve(CHANGE_TABLE, 'state', args.state)}`);
    }
    if (args.assignmentGroup !== undefined) {
      const group = await resolveReference(
        client,
        GROUP_REFERENCE,
        args.assignmentGroup,
        'assignmentGroup',
      );
      parts.push(`assignment_group=${group.sysId}`);
    }
    if (args.plannedAfter !== undefined) {
      if (!ISO_DATE.test(args.plannedAfter)) {
        throw new ValidationError('plannedAfter', 'must be a date like 2026-01-31');
      }
      parts.push(`start_date>=${args.plannedAfter} 00:00:00`);
    }
    if (args.query !== undefined && args.query.trim() !== '') {
      const extra = validateEncodedQuery(args.query, 'query');
      if (extra.tokens.some((t) => t.kind === 'condition' && t.join === 'nq')) {
        throw new ValidationError('query', 'must not use ^NQ (it would drop the other filters)');
      }
      parts.push(extra.query);
    }
    return queryRecords(ctx, {
      table: CHANGE_TABLE,
      query: joinAnd(...parts),
      orderBy: { field: 'opened_at', desc: true },
      fields: args.fields ?? DEFAULT_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});

export const changeGet = defineTool({
  name: 'change_get',
  title: 'Get a change request',
  description:
    'Get one change request by number or sys_id, with its change tasks. State and approval are shown with display values. Use change_next_states for the valid transitions.',
  group: 'change',
  tier: 'read',
  requiredRoles: CHANGE_READ_ROLES,
  inputSchema: z.object({ instance: instanceInput, id: idInput }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.id);
    const record = await getRecord(ctx, { table: CHANGE_TABLE, sysId });
    const tasks = await chgCall(ctx, 'GET', ['change', sysId, 'task']);
    const list = Array.isArray(tasks) ? tasks : [];
    return {
      ...resultBase(ctx),
      table: CHANGE_TABLE,
      sysId,
      record,
      tasks: { count: list.length, items: list },
    };
  },
});

export const changeNextStates = defineTool({
  name: 'change_next_states',
  title: 'Valid next states of a change',
  description:
    'List the states a change request can move to now, as ServiceNow allows them for its type and current state. Pass one of them to change_update as the state field.',
  group: 'change',
  tier: 'read',
  requiredRoles: CHANGE_READ_ROLES,
  inputSchema: z.object({ instance: instanceInput, id: idInput }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.id);
    const result = await chgCall(ctx, 'GET', ['change', sysId, 'nextstates']);
    return { ...resultBase(ctx), sysId, nextStates: result };
  },
});

export const changeTemplatesList = defineTool({
  name: 'change_templates_list',
  title: 'List standard change templates',
  description:
    'List standard change templates. Use a template sys_id as templateId in change_create with type standard. text filters by template name.',
  group: 'change',
  tier: 'read',
  requiredRoles: CHANGE_READ_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words to find in the template name.'),
  }),
  handler: async (args, ctx) => {
    const text = args.text?.trim();
    const params =
      text === undefined || text === ''
        ? undefined
        : { sysparm_query: condition('short_description', 'LIKE', text, 'text') };
    const result = await chgCall(ctx, 'GET', ['change', 'standard', 'template'], {
      ...(params === undefined ? {} : { params }),
    });
    const list = Array.isArray(result) ? result : [];
    return { ...resultBase(ctx), count: list.length, templates: list };
  },
});

export const changeConflictStatus = defineTool({
  name: 'change_conflict_status',
  title: 'Conflict check status',
  description:
    'Read the status and results of the latest conflict check on a change request (start one with change_conflict_check). Check again later while the state is still running.',
  group: 'change',
  tier: 'read',
  requiredRoles: CHANGE_READ_ROLES,
  inputSchema: z.object({ instance: instanceInput, id: idInput }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.id);
    const result = await chgCall(ctx, 'GET', ['change', sysId, 'conflict']);
    return { ...resultBase(ctx), sysId, conflict: result };
  },
});
