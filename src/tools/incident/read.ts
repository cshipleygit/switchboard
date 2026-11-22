/** `incident_search` and `incident_get` (SPEC §8.3). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { fitList, getRecord, listAttachments, readJournal, resultBase } from '../generic/index.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { idInput, resolveRecordId } from '../itsm/common.js';
import { searchTasks } from '../itsm/search.js';

const JOURNAL_ENTRIES = 20;

export const incidentSearch = defineTool({
  name: 'incident_search',
  title: 'Search incidents',
  description:
    'Find incidents, newest first. Open ones only unless active is false. State is a label (e.g. "In Progress"); people and groups can be names or sys_ids. text matches short description, description or number. query adds an encoded query (ANDed).',
  group: 'incident',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the short description, description or number.'),
    state: z
      .string()
      .max(80)
      .optional()
      .describe('State label, e.g. "In Progress". See choice_list.'),
    priority: z.number().int().min(1).max(5).optional().describe('Priority 1 (critical) to 5.'),
    assignedToMe: z.boolean().optional().describe('Only incidents assigned to the connected user.'),
    assignmentGroup: z.string().max(200).optional().describe('Group name or sys_id.'),
    caller: z
      .string()
      .max(200)
      .optional()
      .describe('Caller user name, email, full name or sys_id.'),
    openedAfter: z
      .string()
      .max(10)
      .optional()
      .describe('Only incidents opened on or after this date (YYYY-MM-DD).'),
    active: z
      .boolean()
      .optional()
      .describe('true (default) = open incidents, false = closed ones.'),
    query: z.string().max(4000).optional().describe('Extra encoded query, ANDed with the rest.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: (args, ctx) => searchTasks(ctx, 'incident', args),
});

export const incidentGet = defineTool({
  name: 'incident_get',
  title: 'Get an incident',
  description:
    'Get one incident by number or sys_id, with its latest 20 comments and work notes and its attachment list (metadata only; use attachment_download for content). Set includeJournal false to skip the journal.',
  group: 'incident',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    includeJournal: z
      .boolean()
      .optional()
      .describe('Include the latest 20 journal entries (default true).'),
  }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, 'incident', args.id);
    const record = await getRecord(ctx, { table: 'incident', sysId });
    const attachments = await listAttachments(ctx, { table: 'incident', sysId, limit: 20 });
    const base = { ...resultBase(ctx), table: 'incident', sysId, record };

    const attachmentPart = {
      count: attachments.attachments.length,
      ...(attachments.total === undefined ? {} : { total: attachments.total }),
      items: attachments.attachments,
    };
    if (args.includeJournal === false) return { ...base, attachments: attachmentPart };

    const journal = await readJournal(ctx, {
      table: 'incident',
      sysId,
      limit: JOURNAL_ENTRIES,
    });
    const fitted = fitList(
      ctx,
      journal.entries as unknown as Record<string, unknown>[],
      { ...base, attachments: attachmentPart },
      0,
      journal.nextOffset,
    );
    return {
      ...base,
      attachments: attachmentPart,
      journal: {
        count: fitted.records.length,
        ...(journal.total === undefined ? {} : { total: journal.total }),
        ...(fitted.truncated ? { truncated: true } : {}),
        entries: fitted.records,
      },
    };
  },
});
