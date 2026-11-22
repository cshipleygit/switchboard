/** `change_create`, `change_update`, `change_task_create`, `change_conflict_check` (SPEC §8.5). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { resultBase } from '../generic/index.js';
import {
  buildTaskBody,
  changeLines,
  extraFieldsInput,
  idInput,
  optionalOf,
  resolveRecordId,
  touchedFields,
} from '../itsm/common.js';
import { CHANGE_TABLE, CHANGE_WRITE_ROLES, chgCall } from './common.js';

const text = (what: string, max = 10_000) => z.string().min(1).max(max).describe(what);

const fieldsInput = extraFieldsInput;

export const changeCreate = defineTool({
  name: 'change_create',
  title: 'Create a change request',
  description:
    'Create a normal, emergency or standard change. Standard needs templateId (see change_templates_list); other types must not pass one. fields sets more columns (reference fields take a sys_id). Returns the new number and sys_id.',
  group: 'change',
  tier: 'write',
  requiredRoles: CHANGE_WRITE_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    type: z.enum(['normal', 'standard', 'emergency']).describe('Change type.'),
    templateId: z.string().max(32).optional().describe('Standard change template sys_id.'),
    shortDescription: text('One-line summary.', 160),
    description: optionalOf(text('Full description.')),
    fields: fieldsInput,
  }),
  summary: (args) => ({
    action: `Create a ${String(args['type'])} change`,
    target: 'a new change request',
    changes: changeLines(
      touchedFields({
        shortDescription: 'x',
        ...(args['description'] === undefined ? {} : { description: 'x' }),
        extraFields: (args['fields'] as Record<string, never> | undefined) ?? {},
      }),
    ),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    if (args.type === 'standard') {
      if (args.templateId === undefined || !SYS_ID.test(args.templateId)) {
        throw new ValidationError('templateId', 'is required for a standard change (a sys_id)');
      }
    } else if (args.templateId !== undefined) {
      throw new ValidationError('templateId', 'is only for standard changes');
    }
    const body = await buildTaskBody(ctx, CHANGE_TABLE, {
      shortDescription: args.shortDescription,
      description: args.description,
      extraFields: args.fields,
    });
    const segments =
      args.type === 'standard'
        ? ['change', 'standard', args.templateId as string]
        : ['change', args.type];
    const record = await chgCall(ctx, 'POST', segments, { body });
    return { ...resultBase(ctx), table: CHANGE_TABLE, created: true, record };
  },
});

export const changeUpdate = defineTool({
  name: 'change_update',
  title: 'Update a change request',
  description:
    'Update fields of a change by number or sys_id. Only the fields you pass change. State moves must be valid next states (see change_next_states); use the stored state value or label ServiceNow accepts.',
  group: 'change',
  tier: 'write',
  requiredRoles: CHANGE_WRITE_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    fields: z
      .record(z.string().max(80), z.union([z.string().max(10_000), z.number(), z.boolean()]))
      .describe(
        'Fields to set, as field name to value. System (sys_*) and password fields are refused.',
      ),
  }),
  summary: (args) => ({
    action: 'Update change request',
    target: `change ${String(args['id'])}`,
    changes: changeLines(
      Object.keys((args['fields'] as Record<string, unknown> | undefined) ?? {}),
    ),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, CHANGE_TABLE, { extraFields: args.fields });
    if (Object.keys(body).length === 0) {
      throw new SnError('VALIDATION_ERROR', 'Nothing to update: pass at least one field', {
        data: { argument: 'fields' },
      });
    }
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.id);
    const record = await chgCall(ctx, 'PATCH', ['change', sysId], { body });
    return { ...resultBase(ctx), table: CHANGE_TABLE, updated: true, record };
  },
});

export const changeTaskCreate = defineTool({
  name: 'change_task_create',
  title: 'Add a change task',
  description:
    'Add a change task to a change request (by number or sys_id). fields sets more columns, e.g. assignment_group as a sys_id. Returns the new task.',
  group: 'change',
  tier: 'write',
  requiredRoles: CHANGE_WRITE_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    changeId: idInput,
    shortDescription: text('One-line summary of the task.', 160),
    fields: fieldsInput,
  }),
  summary: (args) => ({
    action: 'Add a change task',
    target: `change ${String(args['changeId'])}`,
    changes: changeLines([
      'short_description',
      ...Object.keys((args['fields'] as object | undefined) ?? {}),
    ]),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, 'change_task', {
      shortDescription: args.shortDescription,
      extraFields: args.fields,
    });
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.changeId, 'changeId');
    const record = await chgCall(ctx, 'POST', ['change', sysId, 'task'], { body });
    return { ...resultBase(ctx), changeSysId: sysId, created: true, task: record };
  },
});

export const changeConflictCheck = defineTool({
  name: 'change_conflict_check',
  title: 'Start a conflict check',
  description:
    'Start conflict detection for a change. Needs planned start and end dates and a CI on the change, else ServiceNow answers 400. Runs in the background; read the outcome with change_conflict_status.',
  group: 'change',
  tier: 'write',
  requiredRoles: CHANGE_WRITE_ROLES,
  inputSchema: z.object({ instance: instanceInput, id: idInput }),
  summary: (args) => ({
    action: 'Start a conflict check',
    target: `change ${String(args['id'])}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, CHANGE_TABLE, args.id);
    const result = await chgCall(ctx, 'POST', ['change', sysId, 'conflict']);
    return { ...resultBase(ctx), sysId, started: true, conflict: result };
  },
});
