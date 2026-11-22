/** Flow Designer read tools (SPEC §8.12): flows, their components, executions and action types. */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { getRecord, queryRecords, resultBase } from '../generic/index.js';
import { limitInput, offsetInput } from '../generic/common.js';
import {
  FLOW_TABLE,
  flowIdInput,
  labelOf,
  rawOf,
  recordsOf,
  resolveFlowId,
  scopeClause,
  scopeInput,
} from './common.js';

// ---------------------------------------------------------------------------
// flow_list

export const flowList = defineTool({
  name: 'flow_list',
  title: 'List flows and subflows',
  description:
    'List Flow Designer flows and subflows, A to Z by name: sys_id, name, internal name, kind, status (draft or published), active, scope. text matches name, internal name or description. Use flow_get for the structure.',
  group: 'flow',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the name, internal name or description.'),
    active: z.boolean().optional().describe('Only active (true) or inactive (false) flows.'),
    kind: z.enum(['flow', 'subflow']).optional().describe('Only flows or only subflows.'),
    scope: scopeInput,
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: (args, ctx) => {
    const parts: string[] = [];
    if (args.text !== undefined && args.text.trim() !== '') {
      const text = args.text.trim();
      parts.push(
        [
          condition('name', 'LIKE', text),
          `OR${condition('internal_name', 'LIKE', text)}`,
          `OR${condition('description', 'LIKE', text)}`,
        ].join('^'),
      );
    }
    if (args.active !== undefined) parts.push(`active=${args.active}`);
    if (args.kind !== undefined) parts.push(`type=${args.kind}`);
    const scope = scopeClause(args.scope);
    if (scope !== '') parts.push(scope);
    return queryRecords(ctx, {
      table: FLOW_TABLE,
      query: joinAnd(...parts),
      orderBy: { field: 'name' },
      fields: [
        'sys_id',
        'name',
        'internal_name',
        'type',
        'status',
        'active',
        'sys_scope',
        'description',
        'run_as',
        'sys_updated_on',
      ],
      limit: args.limit,
      offset: args.offset,
    });
  },
});

// ---------------------------------------------------------------------------
// flow_get

const PER_COMPONENT = 200;

interface Step {
  readonly kind: 'action' | 'logic' | 'subflow';
  readonly order: number;
  readonly uiId: string;
  readonly parentUiId: string;
  readonly name: string;
  readonly ref: string;
  readonly note: string;
}

const num = (v: unknown): number => {
  const n = Number(rawOf(v));
  return Number.isFinite(n) ? n : 0;
};

async function components(
  ctx: Parameters<typeof queryRecords>[0],
  table: string,
  query: string,
  fields: string[],
): Promise<{ rows: Array<Record<string, unknown>>; truncated: boolean }> {
  const res = await queryRecords(ctx, {
    table,
    query,
    fields,
    limit: PER_COMPONENT,
    displayValue: 'both',
  });
  const rows = recordsOf(res);
  return { rows, truncated: res['truncated'] === true || res['nextOffset'] !== undefined };
}

export const flowGet = defineTool({
  name: 'flow_get',
  title: 'Get a flow summary',
  description:
    'Summary of one flow or subflow by sys_id or internal name: its header, trigger, the ordered steps (actions, logic such as If or For Each, subflow calls) with parent nesting, and inputs and outputs. Structure only, no step values or scripts.',
  group: 'flow',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, id: flowIdInput }),
  handler: async (args, ctx) => {
    const flowId = await resolveFlowId(ctx, args.id);
    const flow = await getRecord(ctx, {
      table: FLOW_TABLE,
      sysId: flowId,
      fields: [
        'sys_id',
        'name',
        'internal_name',
        'type',
        'status',
        'active',
        'description',
        'run_as',
        'sys_scope',
        'sys_updated_on',
        'sys_updated_by',
      ],
    });
    const byFlow = `flow=${flowId}`;
    const [triggers, actions, logic, subflows, inputs, outputs] = await Promise.all([
      components(ctx, 'sys_hub_trigger_instance_v2', byFlow, [
        'sys_id',
        'name',
        'trigger_type',
        'display_text',
        'trigger_definition',
      ]),
      components(ctx, 'sys_hub_action_instance_v2', byFlow, [
        'sys_id',
        'order',
        'ui_id',
        'parent_ui_id',
        'display_text',
        'action_type',
      ]),
      components(ctx, 'sys_hub_flow_logic_instance_v2', byFlow, [
        'sys_id',
        'order',
        'ui_id',
        'parent_ui_id',
        'display_text',
        'logic_definition',
      ]),
      components(ctx, 'sys_hub_sub_flow_instance_v2', byFlow, [
        'sys_id',
        'order',
        'ui_id',
        'parent_ui_id',
        'display_text',
        'subflow',
      ]),
      components(ctx, 'sys_hub_flow_input', `model=${flowId}`, [
        'sys_id',
        'element',
        'label',
        'internal_type',
        'mandatory',
        'order',
      ]),
      components(ctx, 'sys_hub_flow_output', `model=${flowId}`, [
        'sys_id',
        'element',
        'label',
        'internal_type',
        'mandatory',
        'order',
      ]),
    ]);

    const steps: Step[] = [
      ...actions.rows.map((r): Step => ({
        kind: 'action',
        order: num(r['order']),
        uiId: rawOf(r['ui_id']),
        parentUiId: rawOf(r['parent_ui_id']),
        name: labelOf(r['action_type']),
        ref: rawOf(r['action_type']),
        note: labelOf(r['display_text']),
      })),
      ...logic.rows.map((r): Step => ({
        kind: 'logic',
        order: num(r['order']),
        uiId: rawOf(r['ui_id']),
        parentUiId: rawOf(r['parent_ui_id']),
        name: labelOf(r['logic_definition']),
        ref: rawOf(r['logic_definition']),
        note: labelOf(r['display_text']),
      })),
      ...subflows.rows.map((r): Step => ({
        kind: 'subflow',
        order: num(r['order']),
        uiId: rawOf(r['ui_id']),
        parentUiId: rawOf(r['parent_ui_id']),
        name: labelOf(r['subflow']),
        ref: rawOf(r['subflow']),
        note: labelOf(r['display_text']),
      })),
    ].sort((a, b) => a.order - b.order);

    const variables = (rows: Array<Record<string, unknown>>) =>
      rows
        .map((r) => ({
          name: rawOf(r['element']),
          label: labelOf(r['label']),
          type: labelOf(r['internal_type']),
          mandatory: rawOf(r['mandatory']) === 'true',
          order: num(r['order']),
        }))
        .sort((a, b) => a.order - b.order);

    const truncated = [triggers, actions, logic, subflows, inputs, outputs].some(
      (c) => c.truncated,
    );
    return {
      ...resultBase(ctx),
      sysId: flowId,
      flow,
      triggers: triggers.rows.map((r) => ({
        name: labelOf(r['name']),
        type: rawOf(r['trigger_type']),
        definition: labelOf(r['trigger_definition']),
        note: labelOf(r['display_text']),
      })),
      stepCount: steps.length,
      steps,
      inputs: variables(inputs.rows),
      outputs: variables(outputs.rows),
      ...(truncated ? { truncated: true } : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// flow_execution_list

const STATE = /^[A-Za-z_]{1,30}$/;
const SINCE = /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2})?$/;

export const flowExecutionList = defineTool({
  name: 'flow_execution_list',
  title: 'List flow executions',
  description:
    'List recent Flow Designer executions (sys_flow_context), newest first: name, state, error state and message, run time (ms), source table and record. state is e.g. COMPLETE, ERROR, WAITING, CANCELLED. since is YYYY-MM-DD (UTC).',
  group: 'flow',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    flowId: z.string().regex(SYS_ID, 'must be a sys_id').optional().describe('Flow sys_id.'),
    state: z.string().max(30).optional().describe('Execution state, e.g. ERROR or COMPLETE.'),
    since: z
      .string()
      .max(19)
      .optional()
      .describe('Only executions created on or after this date (YYYY-MM-DD, or with HH:MM:SS).'),
    errorsOnly: z.boolean().optional().describe('Only executions in state ERROR. Default false.'),
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: (args, ctx) => {
    const parts: string[] = [];
    if (args.flowId !== undefined) parts.push(`flow=${args.flowId}`);
    if (args.errorsOnly === true) {
      if (args.state !== undefined && args.state.toUpperCase() !== 'ERROR') {
        throw new ValidationError('state', 'conflicts with errorsOnly; leave one of them out');
      }
      parts.push('state=ERROR');
    } else if (args.state !== undefined) {
      if (!STATE.test(args.state)) {
        throw new ValidationError('state', 'must be a state such as ERROR or COMPLETE');
      }
      parts.push(`state=${args.state.toUpperCase()}`);
    }
    if (args.since !== undefined) {
      if (!SINCE.test(args.since)) {
        throw new ValidationError('since', 'must be a date like 2026-01-31');
      }
      const stamp = args.since.length === 10 ? `${args.since} 00:00:00` : args.since;
      parts.push(`sys_created_on>=${stamp}`);
    }
    return queryRecords(ctx, {
      table: 'sys_flow_context',
      query: joinAnd(...parts),
      orderBy: { field: 'sys_created_on', desc: true },
      fields: [
        'sys_id',
        'name',
        'flow',
        'state',
        'error_state',
        'error_message',
        'run_time',
        'source_table',
        'source_record',
        'is_test_run',
        'sys_created_on',
      ],
      limit: args.limit,
      offset: args.offset,
    });
  },
});

// ---------------------------------------------------------------------------
// flow_execution_get

const MAX_LOG_LINES = 200;

export const flowExecutionGet = defineTool({
  name: 'flow_execution_get',
  title: 'Get one flow execution',
  description:
    'One flow execution by sys_flow_context sys_id: state, error state and message, run time, source record, and up to 200 log lines (level, message, action, in order) from sys_flow_log.',
  group: 'flow',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    contextId: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .describe('The execution (sys_flow_context) sys_id, from flow_execution_list.'),
  }),
  handler: async (args, ctx) => {
    const execution = await getRecord(ctx, {
      table: 'sys_flow_context',
      sysId: args.contextId,
      fields: [
        'sys_id',
        'name',
        'flow',
        'state',
        'error_state',
        'error_message',
        'run_time',
        'source_table',
        'source_record',
        'is_test_run',
        'calling_source',
        'execution_id',
        'sys_created_on',
        'sys_created_by',
      ],
      fullFields: ['error_message'],
    });
    const logs = await queryRecords(ctx, {
      table: 'sys_flow_log',
      query: `context=${args.contextId}`,
      orderBy: { field: 'order' },
      fields: ['order', 'level', 'message', 'operation', 'action', 'sys_created_on'],
      limit: MAX_LOG_LINES,
    });
    const lines = recordsOf(logs);
    if (execution['sys_id'] === undefined) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape');
    }
    return {
      ...resultBase(ctx),
      contextId: args.contextId,
      execution,
      logCount: lines.length,
      ...(logs['truncated'] === true || logs['nextOffset'] !== undefined
        ? { logsTruncated: true }
        : {}),
      logs: lines,
    };
  },
});

// ---------------------------------------------------------------------------
// flow_action_list

export const flowActionList = defineTool({
  name: 'flow_action_list',
  title: 'List flow action types',
  description:
    'List the active action types Flow Designer offers (core and spoke actions): sys_id, name, internal name, description, category, scope. text matches name, internal name or description.',
  group: 'flow',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the name, internal name or description.'),
    scope: scopeInput,
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: (args, ctx) => {
    const parts = ['active=true'];
    if (args.text !== undefined && args.text.trim() !== '') {
      const text = args.text.trim();
      parts.push(
        [
          condition('name', 'LIKE', text),
          `OR${condition('internal_name', 'LIKE', text)}`,
          `OR${condition('description', 'LIKE', text)}`,
        ].join('^'),
      );
    }
    const scope = scopeClause(args.scope);
    if (scope !== '') parts.push(scope);
    return queryRecords(ctx, {
      table: 'sys_hub_action_type_definition',
      query: joinAnd(...parts),
      orderBy: { field: 'name' },
      fields: ['sys_id', 'name', 'internal_name', 'description', 'category', 'sys_scope'],
      limit: args.limit,
      offset: args.offset,
    });
  },
});
