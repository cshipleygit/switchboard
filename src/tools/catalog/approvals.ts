/** `approval_list` and `approval_decide` (SPEC §8.6): table `sysapproval_approver`. */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { servicesFor } from '../../sn/services.js';
import { sysId, tableName } from '../../validation/identifiers.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { getRecord, queryRecords, resultBase } from '../generic/index.js';
import { sysIdArg, rawOf } from './common.js';
import { writeTableRecord } from '../itsm/table-write.js';

const LIST_FIELDS = [
  'sys_id',
  'state',
  'approver',
  'sysapproval',
  'document_id',
  'source_table',
  'comments',
  'due_date',
  'sys_created_on',
];

export const approvalList = defineTool({
  name: 'approval_list',
  title: 'List approvals',
  description:
    "List approvals, newest first. By default only the connected user's pending ones (state Requested). mine false lists everyone's. sourceTable limits to the approving record's table, e.g. change_request or sc_req_item.",
  group: 'catalog',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    mine: z
      .boolean()
      .optional()
      .describe('Only approvals assigned to the connected user (default true).'),
    state: z
      .string()
      .max(80)
      .optional()
      .describe('Approval state label, e.g. "Approved" (default "Requested").'),
    sourceTable: z.string().max(80).optional().describe('Table of the record being approved.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { choices } = servicesFor(client);
    const state = await choices.resolve('sysapproval_approver', 'state', args.state ?? 'requested');
    const parts = [`state=${state}`];
    if (args.mine !== false) parts.push('approver=javascript:gs.getUserID()');
    if (args.sourceTable !== undefined) {
      parts.push(`source_table=${tableName(args.sourceTable, 'sourceTable')}`);
    }
    return queryRecords(ctx, {
      table: 'sysapproval_approver',
      query: parts.join('^'),
      orderBy: { field: 'sys_created_on', desc: true },
      fields: args.fields ?? LIST_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});

export const approvalDecide = defineTool({
  name: 'approval_decide',
  title: 'Approve or reject',
  description:
    'Approve or reject one pending approval (from approval_list). An approval that is no longer Requested is refused. comments are recorded with the decision. ServiceNow decides whether the connected user may act on it.',
  group: 'catalog',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    approvalId: sysIdArg('The approval sys_id (sysapproval_approver).'),
    decision: z.enum(['approved', 'rejected']).describe('approved or rejected.'),
    comments: z.string().min(1).max(4000).optional().describe('Reason or note for the decision.'),
  }),
  summary: (args) => ({
    action: `Mark an approval ${String(args['decision'])}`,
    target: `approval ${String(args['approvalId'])}`,
    changes: ['sets state', ...(args['comments'] === undefined ? [] : ['sets comments'])],
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const approvalId = sysId(args.approvalId, 'approvalId');
    const current = await getRecord(ctx, {
      table: 'sysapproval_approver',
      sysId: approvalId,
      fields: ['state'],
      displayValue: 'raw',
    });
    const state = rawOf(current['state']);
    if (state !== 'requested') {
      throw new SnError(
        'VALIDATION_ERROR',
        `approvalId: the approval is already ${state || 'decided'}`,
        {
          data: { argument: 'approvalId' },
          hint: 'Only approvals in state Requested can be decided.',
        },
      );
    }
    const record = await writeTableRecord(
      ctx,
      'sysapproval_approver',
      approvalId,
      {
        state: args.decision,
        ...(args.comments === undefined ? {} : { comments: args.comments }),
      },
      ['sys_id', 'state', 'approver', 'sysapproval', 'source_table', 'comments'],
    );
    return { ...resultBase(ctx), table: 'sysapproval_approver', decided: args.decision, record };
  },
});
