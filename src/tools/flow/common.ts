/**
 * Pieces shared by the Flow Designer read tools (SPEC §8.12): the flow id input, scope filter,
 * and small readers for the `{ value, display_value }` pairs that display value `both` returns.
 *
 * Confirmed on the PDI (2026-11-22): the component tables (`sys_hub_trigger_instance_v2`,
 * `sys_hub_action_instance_v2`, `sys_hub_flow_logic_instance_v2`, `sys_hub_sub_flow_instance_v2`)
 * link to the flow through `flow`; `sys_hub_flow_input`/`sys_hub_flow_output` through `model`;
 * `sys_flow_context.flow` is a plain string holding the flow sys_id (not a reference);
 * `sys_flow_log.context` references `sys_flow_context`.
 */
import * as z from 'zod/v4';
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { queryRecords } from '../generic/index.js';

export const FLOW_TABLE = 'sys_hub_flow';

export const flowIdInput = z
  .string()
  .min(1)
  .max(100)
  .describe('Flow or subflow: its sys_id (32 hex characters) or its internal name.');

export const scopeInput = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe('Application scope: the scope name such as global or x_acme_app, or the scope sys_id.');

const SCOPE_NAME = /^[a-z0-9_]{1,80}$/;

/** An encoded-query clause for an application scope given as a scope name or sys_id. */
export function scopeClause(scope: string | undefined, argument = 'scope'): string {
  if (scope === undefined) return '';
  const value = scope.trim();
  if (SYS_ID.test(value)) return `sys_scope=${value}`;
  if (!SCOPE_NAME.test(value)) {
    throw new ValidationError(argument, 'must be a scope name such as x_acme_app, or a sys_id');
  }
  return `sys_scope.scope=${value}`;
}

const INTERNAL_NAME = /^[A-Za-z0-9_.-]{1,100}$/;

/** Resolves a flow sys_id or internal name to the flow's sys_id. */
export async function resolveFlowId(ctx: ToolContext, input: string): Promise<string> {
  const value = input.trim();
  if (SYS_ID.test(value)) return value;
  if (!INTERNAL_NAME.test(value)) {
    throw new ValidationError('id', 'must be a sys_id or an internal name such as my_flow');
  }
  const found = await queryRecords(ctx, {
    table: FLOW_TABLE,
    query: `internal_name=${value}`,
    fields: ['sys_id'],
    limit: 2,
    displayValue: 'raw',
  });
  const records = found['records'] as Array<Record<string, unknown>>;
  if (records.length === 0)
    throw new SnError('NOT_FOUND', `id: no flow with internal name ${value}`);
  if (records.length > 1) {
    throw new SnError('REFERENCE_AMBIGUOUS', `id: several flows have the internal name ${value}`, {
      hint: 'Use the flow sys_id.',
    });
  }
  return String(records[0]?.['sys_id'] ?? '');
}

/** The stored value of a field returned with display value `both` (a pair or a plain string). */
export function rawOf(v: unknown): string {
  if (v !== null && typeof v === 'object') {
    const value = (v as { value?: unknown }).value;
    return typeof value === 'string' ? value : '';
  }
  return typeof v === 'string' ? v : '';
}

/** The label of a field returned with display value `both`. */
export function labelOf(v: unknown): string {
  if (v !== null && typeof v === 'object') {
    const o = v as { display?: unknown; display_value?: unknown; value?: unknown };
    const d = o.display ?? o.display_value;
    if (typeof d === 'string' && d !== '') return d;
    return typeof o.value === 'string' ? o.value : '';
  }
  return typeof v === 'string' ? v : '';
}

export function recordsOf(result: Record<string, unknown>): Array<Record<string, unknown>> {
  const records = result['records'];
  return Array.isArray(records) ? (records as Array<Record<string, unknown>>) : [];
}
