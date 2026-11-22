/** `incident_create`, `incident_update`, `incident_add_note` and `incident_resolve` (SPEC Â§8.3). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { servicesFor } from '../../sn/services.js';
import { resultBase } from '../generic/index.js';
import {
  buildTaskBody,
  optionalOf,
  changeLines,
  extraFieldsInput,
  idInput,
  impactUrgencyInput,
  resolveRecordId,
  touchedFields,
  writeRecord,
} from '../itsm/common.js';

const text = (what: string, max = 10_000) => z.string().min(1).max(max).describe(what);

const FIELD_INPUTS = {
  description: optionalOf(text('Full description.')),
  caller: optionalOf(text('Caller: user name, email, full name or sys_id.', 200)),
  category: optionalOf(text('Category value, e.g. inquiry or software.', 80)),
  subcategory: optionalOf(text('Subcategory value.', 80)),
  impact: optionalOf(impactUrgencyInput('Impact')),
  urgency: optionalOf(impactUrgencyInput('Urgency')),
  assignmentGroup: optionalOf(text('Assignment group name or sys_id.', 200)),
  assignedTo: optionalOf(text('Assignee: user name, email, full name or sys_id.', 200)),
  cmdbCi: optionalOf(text('Configuration item name or sys_id.', 200)),
  extraFields: extraFieldsInput,
};

export const incidentCreate = defineTool({
  name: 'incident_create',
  title: 'Create an incident',
  description:
    'Create an incident. People, group and CI can be names or sys_ids; a name that matches none or several is refused with candidates. Impact and urgency are 1-3 (priority is derived by ServiceNow). Returns the new number and sys_id.',
  group: 'incident',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    shortDescription: text('One-line summary.', 160),
    ...FIELD_INPUTS,
  }),
  summary: (args) => ({
    action: 'Create incident',
    target: 'a new incident',
    changes: changeLines(touchedFields(args)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, 'incident', args);
    const { record } = await writeRecord(ctx, 'incident', undefined, body);
    return { ...resultBase(ctx), table: 'incident', created: true, record };
  },
});

export const incidentUpdate = defineTool({
  name: 'incident_update',
  title: 'Update an incident',
  description:
    'Update fields of an incident by number or sys_id. Only the fields you pass change. State is a label (e.g. "In Progress"); to resolve with close code and notes use incident_resolve. Notes go through incident_add_note.',
  group: 'incident',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    shortDescription: optionalOf(text('New one-line summary.', 160)),
    state: optionalOf(text('State label, e.g. "In Progress". See choice_list.', 80)),
    ...FIELD_INPUTS,
  }),
  summary: (args) => ({
    action: 'Update incident',
    target: `incident ${String(args['id'])}`,
    changes: changeLines(touchedFields(args)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, 'incident', args);
    if (Object.keys(body).length === 0) {
      throw new SnError('VALIDATION_ERROR', 'Nothing to update: pass at least one field', {
        data: { argument: 'arguments' },
      });
    }
    const sysId = await resolveRecordId(ctx, 'incident', args.id);
    const { record } = await writeRecord(ctx, 'incident', sysId, body);
    return { ...resultBase(ctx), table: 'incident', updated: true, record };
  },
});

export const incidentAddNote = defineTool({
  name: 'incident_add_note',
  title: 'Add a comment or work note',
  description:
    'Add a note to an incident. kind comment is customer-visible (the caller may be notified); work_note is internal. Notes cannot be edited or removed afterwards.',
  group: 'incident',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    text: text('The note text.'),
    kind: z
      .enum(['comment', 'work_note'])
      .describe('comment = visible to the caller, work_note = internal.'),
  }),
  summary: (args) => ({
    action: `Add a ${String(args['kind'])} to an incident`,
    target: `incident ${String(args['id'])}`,
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, 'incident', args.id);
    const field = args.kind === 'comment' ? 'comments' : 'work_notes';
    const { record } = await writeRecord(ctx, 'incident', sysId, { [field]: args.text });
    return { ...resultBase(ctx), table: 'incident', noteAdded: args.kind, record };
  },
});

export const incidentResolve = defineTool({
  name: 'incident_resolve',
  title: 'Resolve or close an incident',
  description:
    'Resolve an incident (default) or close it. closeCode is a label from choice_list (incident.close_code); closeNotes is required by ServiceNow. Business rules may refuse the transition: the error says why.',
  group: 'incident',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    closeCode: text('Close code label, e.g. "Solution provided". See choice_list.', 80),
    closeNotes: text('Resolution notes.'),
    to: z.enum(['resolved', 'closed']).optional().describe('resolved (default) or closed.'),
  }),
  summary: (args) => ({
    action: `Mark incident ${String(args['to'] ?? 'resolved')}`,
    target: `incident ${String(args['id'])}`,
    changes: changeLines(['state', 'close_code', 'close_notes']),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { choices } = servicesFor(client);
    const to = args.to ?? 'resolved';
    const state = await choices.resolve(
      'incident',
      'state',
      to === 'closed' ? 'Closed' : 'Resolved',
    );
    const closeCode = await choices.resolve('incident', 'close_code', args.closeCode);
    const sysId = await resolveRecordId(ctx, 'incident', args.id);
    const { record } = await writeRecord(ctx, 'incident', sysId, {
      state,
      close_code: closeCode,
      close_notes: args.closeNotes,
    });
    return { ...resultBase(ctx), table: 'incident', resolvedTo: to, record };
  },
});
