/** `problem_search` and `problem_get` (SPEC §8.4). */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import type { SnRecord } from '../../sn/shape.js';
import { fitList, getRecord, queryRecords, readJournal, resultBase } from '../generic/index.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { idInput, resolveRecordId } from '../itsm/common.js';
import { searchTasks } from '../itsm/search.js';

const JOURNAL_ENTRIES = 20;
const LINKED_INCIDENTS = 50;

async function linkedIncidents(ctx: ToolContext, problemSysId: string): Promise<SnRecord> {
  const incidents = await queryRecords(ctx, {
    table: 'incident',
    query: `parent=${problemSysId}`,
    fields: ['sys_id', 'number', 'short_description', 'state', 'priority'],
    limit: LINKED_INCIDENTS,
    includeTotal: true,
  });
  return {
    count: incidents['count'],
    ...(incidents['total'] === undefined ? {} : { total: incidents['total'] }),
    ...(incidents['truncated'] === true ? { truncated: true } : {}),
    items: incidents['records'],
  } as SnRecord;
}

export const problemSearch = defineTool({
  name: 'problem_search',
  title: 'Search problems',
  description:
    'Find problems, newest first. Open ones only unless active is false. State is a label (e.g. "Root Cause Analysis"); the group can be a name or sys_id. text matches short description, description or number. query adds an encoded query (ANDed).',
  group: 'problem',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the short description, description or number.'),
    state: z.string().max(80).optional().describe('State label. See choice_list (problem.state).'),
    assignedToMe: z.boolean().optional().describe('Only problems assigned to the connected user.'),
    assignmentGroup: z.string().max(200).optional().describe('Group name or sys_id.'),
    active: z.boolean().optional().describe('true (default) = open problems, false = closed ones.'),
    query: z.string().max(4000).optional().describe('Extra encoded query, ANDed with the rest.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: (args, ctx) => searchTasks(ctx, 'problem', args),
});

export const problemGet = defineTool({
  name: 'problem_get',
  title: 'Get a problem',
  description:
    'Get one problem by number or sys_id, with its latest 20 comments and work notes and the incidents linked to it (incident.parent). Linked incidents show number, summary, state and priority.',
  group: 'problem',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
  }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, 'problem', args.id);
    const record = await getRecord(ctx, { table: 'problem', sysId });
    const base = { ...resultBase(ctx), table: 'problem', sysId, record };
    const linked = await linkedIncidents(ctx, sysId);

    const journal = await readJournal(ctx, { table: 'problem', sysId, limit: JOURNAL_ENTRIES });
    const fitted = fitList(
      ctx,
      journal.entries as unknown as Record<string, unknown>[],
      { ...base, linkedIncidents: linked },
      0,
      journal.nextOffset,
    );
    return {
      ...base,
      linkedIncidents: linked,
      journal: {
        count: fitted.records.length,
        ...(journal.total === undefined ? {} : { total: journal.total }),
        ...(fitted.truncated ? { truncated: true } : {}),
        entries: fitted.records,
      },
    };
  },
});
