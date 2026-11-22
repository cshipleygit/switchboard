/**
 * Pieces shared by the CMDB tools (SPEC §8.9): the class and sys_id inputs, the CMDB Instance API
 * URLs, the compact form of a relation, and the `source` (discovery source) value every CMDB
 * write must carry.
 */
import * as z from 'zod/v4';
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { servicesFor } from '../../sn/services.js';
import { apiUrl, type QueryParams, type SnUrl } from '../../sn/urls.js';
import { SYS_ID, TABLE_NAME } from '../../validation/identifiers.js';

export const classNameInput = z
  .string()
  .regex(TABLE_NAME, 'must be a class (table) name such as cmdb_ci_linux_server')
  .describe('CI class (table) name, e.g. cmdb_ci_linux_server. See cmdb_class_list.');

export const ciSysIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .describe('The CI sys_id (32 hex characters).');

/** `/api/now/cmdb/instance/{className}[/{sysId}[/relation[/{relSysId}]]]`. */
export function instanceUrl(
  origin: string,
  className: string,
  rest: readonly string[] = [],
  params?: QueryParams,
): SnUrl {
  return apiUrl(origin, 'now/cmdb/instance', [className, ...rest], params);
}

/** What a relation looks like in a result. */
export interface CompactRelation {
  readonly relSysId: string;
  /** The relationship type label, e.g. `Runs on::Runs`. */
  readonly type: string;
  readonly typeSysId: string;
  readonly target: { readonly sysId: string; readonly name: string };
}

const MAX_RELATIONS = 100;

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function pair(value: unknown): { value: string; display: string } {
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return { value: str(o['value']), display: str(o['display_value']) };
  }
  return { value: str(value), display: str(value) };
}

/** Reads the `inbound_relations` / `outbound_relations` array of an Instance API result. */
export function compactRelations(value: unknown): {
  relations: CompactRelation[];
  total: number;
} {
  const list = Array.isArray(value) ? (value as unknown[]) : [];
  const relations = list.slice(0, MAX_RELATIONS).map((item): CompactRelation => {
    const o = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {};
    const type = pair(o['type']);
    const target = pair(o['target']);
    return {
      relSysId: str(o['sys_id']),
      type: type.display,
      typeSysId: type.value,
      target: { sysId: target.value, name: target.display },
    };
  });
  return { relations, total: list.length };
}

/** The `result` object of an Instance API response. */
export function resultObject(body: unknown, status: number): Record<string, unknown> {
  const result = (body as { result?: unknown } | undefined)?.result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: status,
    });
  }
  return result as Record<string, unknown>;
}

export const sourceInput = z
  .string()
  .min(1)
  .max(100)
  .optional()
  .describe(
    'Discovery source, one of the discovery_source choices on cmdb_ci. Defaults to the instance cmdb.discoverySource setting.',
  );

/** The discovery source to send: the input (checked against the choice list) or the config default. */
export async function resolveSource(ctx: ToolContext, input: string | undefined): Promise<string> {
  const wanted = input ?? ctx.instance.config.cmdb.discoverySource;
  const client = await ctx.instance.client();
  return servicesFor(client).choices.resolve('cmdb_ci', 'discovery_source', wanted);
}
