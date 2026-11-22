/** `problem_create`, `problem_update` and `problem_link_incident` (SPEC Â§8.4). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { ValidationError } from '../../validation/errors.js';
import { getRecord, resultBase } from '../generic/index.js';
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
  impact: optionalOf(impactUrgencyInput('Impact')),
  urgency: optionalOf(impactUrgencyInput('Urgency')),
  assignmentGroup: optionalOf(text('Assignment group name or sys_id.', 200)),
  assignedTo: optionalOf(text('Assignee: user name, email, full name or sys_id.', 200)),
  cmdbCi: optionalOf(text('Configuration item name or sys_id.', 200)),
  extraFields: extraFieldsInput,
};

const MAX_LINKED = 20;

export const problemCreate = defineTool({
  name: 'problem_create',
  title: 'Create a problem',
  description:
    'Create a problem record. Group, assignee and CI can be names or sys_ids; a name that matches none or several is refused with candidates. Impact and urgency are 1-3. Returns the new number and sys_id.',
  group: 'problem',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    shortDescription: text('One-line summary.', 160),
    ...FIELD_INPUTS,
  }),
  summary: (args) => ({
    action: 'Create problem',
    target: 'a new problem',
    changes: changeLines(touchedFields(args)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, 'problem', args);
    const { record } = await writeRecord(ctx, 'problem', undefined, body);
    return { ...resultBase(ctx), table: 'problem', created: true, record };
  },
});

export const problemUpdate = defineTool({
  name: 'problem_update',
  title: 'Update a problem',
  description:
    'Update a problem by number or sys_id. Only the fields you pass change. State is a label (see choice_list problem.state); some states need extra fields such as a fix or root cause, passed in extraFields. workNote adds an internal note.',
  group: 'problem',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    shortDescription: optionalOf(text('New one-line summary.', 160)),
    state: optionalOf(text('State label. See choice_list (problem.state).', 80)),
    workNote: optionalOf(text('An internal work note to add.')),
    ...FIELD_INPUTS,
  }),
  summary: (args) => ({
    action: 'Update problem',
    target: `problem ${args.id}`,
    changes: changeLines([
      ...touchedFields(args),
      ...(args.workNote === undefined ? [] : ['work_notes']),
    ]),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const body = await buildTaskBody(ctx, 'problem', args);
    if (args.workNote !== undefined) body['work_notes'] = args.workNote;
    if (Object.keys(body).length === 0) {
      throw new SnError('VALIDATION_ERROR', 'Nothing to update: pass at least one field', {
        data: { argument: 'arguments' },
      });
    }
    const sysId = await resolveRecordId(ctx, 'problem', args.id);
    const { record } = await writeRecord(ctx, 'problem', sysId, body);
    return { ...resultBase(ctx), table: 'problem', updated: true, record };
  },
});

export const problemLinkIncident = defineTool({
  name: 'problem_link_incident',
  title: 'Link incidents to a problem',
  description:
    'Link 1-20 incidents (numbers or sys_ids), one update each. Reports per incident whether it was linked; a failure on one does not stop the others. Sets each incident parent to the problem, replacing any parent already set.',
  group: 'problem',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    problemId: idInput,
    incidentIds: z
      .array(z.string().min(1).max(40))
      .min(1)
      .max(MAX_LINKED)
      .describe('Incident numbers or sys_ids (1-20).'),
  }),
  summary: (args) => ({
    action: `Link ${args.incidentIds.length} incident(s) to a problem`,
    target: `problem ${args.problemId}`,
    changes: args.incidentIds.map((i) => `incident ${i}: parent`),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const problem = await resolveRecordId(ctx, 'problem', args.problemId, 'problemId');
    // A sys_id passes through unchecked; make sure the problem exists before touching incidents.
    const target = await getRecord(ctx, { table: 'problem', sysId: problem, fields: ['number'] });

    const results: Array<Record<string, unknown>> = [];
    for (const input of args.incidentIds) {
      try {
        const sysId = await resolveRecordId(ctx, 'incident', input, 'incidentIds');
        const { record } = await writeRecord(ctx, 'incident', sysId, { parent: problem });
        results.push({ id: input, linked: true, sysId, number: record['number'] ?? null });
      } catch (error) {
        if (
          error instanceof SnError &&
          (error.code === 'AUTH_FAILED' || error.code === 'AUTH_REQUIRED')
        ) {
          throw error;
        }
        if (error instanceof SnError || error instanceof ValidationError) {
          results.push({
            id: input,
            linked: false,
            error: { code: error.code, message: error.message },
          });
        } else {
          throw error;
        }
      }
    }
    const linked = results.filter((r) => r['linked'] === true).length;
    return {
      ...resultBase(ctx),
      problem: { sysId: problem, number: target['number'] ?? null },
      linked,
      failed: results.length - linked,
      results,
    };
  },
});
