/**
 * Pieces shared by the identity tools (SPEC §8.8): the id inputs, lookups of a user, group or
 * role, and the group tier resolver (a group that carries any role makes membership changes
 * `elevated`, SPEC §6.1).
 */
import * as z from 'zod/v4';
import type { Tier } from '../../config/schema.js';
import type { ToolContext } from '../../server/define-tool.js';
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { condition } from '../../validation/encoded-query.js';
import { SYS_ID, userName } from '../../validation/identifiers.js';

export const userIdInput = z
  .string()
  .min(1)
  .max(100)
  .describe('The user: sys_id (32 hex characters) or user_name.');

export const groupIdInput = z
  .string()
  .min(1)
  .max(100)
  .describe('The group: sys_id (32 hex characters) or exact group name.');

export const roleInput = z
  .string()
  .min(1)
  .max(100)
  .describe('The role: exact role name (e.g. itil) or sys_id.');

/** A raw or `{value}` reference field as text. */
export function text(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value !== null && typeof value === 'object') {
    const v = (value as Record<string, unknown>)['value'];
    return typeof v === 'string' ? v : '';
  }
  return '';
}

export interface Named {
  readonly sysId: string;
  readonly name: string;
}

/** Reads one row by a unique query; null when there is none. */
async function findOne(
  client: SnClient,
  table: string,
  query: string,
  fields: readonly string[],
  what: string,
  argument: string,
): Promise<Record<string, unknown> | null> {
  const { records } = await listRecords(client, table, { query, fields, limit: 2 });
  if (records.length > 1) {
    throw new SnError('REFERENCE_AMBIGUOUS', `${argument}: more than one ${what} matches`, {
      hint: 'Pass the sys_id of the one you mean.',
    });
  }
  return (records[0] as Record<string, unknown> | undefined) ?? null;
}

function notFound(what: string, argument: string): SnError {
  return new SnError('REFERENCE_NOT_FOUND', `${argument}: no ${what} matches`, {
    hint: 'Use user_search, group_search or the role name as shown in ServiceNow.',
  });
}

/** Resolves a user by sys_id or user_name and checks that it exists. */
export async function resolveUser(
  ctx: ToolContext,
  id: string,
  argument = 'userId',
): Promise<Named & { readonly userName: string }> {
  const client = await ctx.instance.client();
  const query = SYS_ID.test(id)
    ? `sys_id=${id}`
    : condition('user_name', '=', userName(id, argument), argument);
  const row = await findOne(
    client,
    'sys_user',
    query,
    ['sys_id', 'user_name', 'name'],
    'user',
    argument,
  );
  if (row === null) throw notFound('user', argument);
  return { sysId: text(row['sys_id']), userName: text(row['user_name']), name: text(row['name']) };
}

/** Resolves a group by sys_id or exact name. */
export async function resolveGroup(
  ctx: ToolContext,
  id: string,
  argument = 'groupId',
): Promise<Named & { readonly parent: string }> {
  const client = await ctx.instance.client();
  const query = SYS_ID.test(id) ? `sys_id=${id}` : condition('name', '=', id, argument);
  const row = await findOne(
    client,
    'sys_user_group',
    query,
    ['sys_id', 'name', 'parent'],
    'group',
    argument,
  );
  if (row === null) throw notFound('group', argument);
  return { sysId: text(row['sys_id']), name: text(row['name']), parent: text(row['parent']) };
}

/** Resolves a role by sys_id or exact name. */
export async function resolveRole(ctx: ToolContext, id: string, argument = 'role'): Promise<Named> {
  const client = await ctx.instance.client();
  const query = SYS_ID.test(id) ? `sys_id=${id}` : condition('name', '=', id, argument);
  const row = await findOne(client, 'sys_user_role', query, ['sys_id', 'name'], 'role', argument);
  if (row === null) throw notFound('role', argument);
  return { sysId: text(row['sys_id']), name: text(row['name']) };
}

const MAX_PARENT_DEPTH = 10;

export interface GroupRoleCheck {
  /** True when the group, or an ancestor it inherits from, carries a role (or the check failed closed). */
  readonly carriesRoles: boolean;
  /** Name of the group that carries the role(s), when found. */
  readonly via?: string;
  /** Why the check failed closed, if it did. */
  readonly failedClosed?: string;
}

/**
 * Whether membership of `group` grants roles. A child group inherits its parent's roles, so
 * the parent chain is walked too (up to 10 levels). Too deep a chain fails closed to roles.
 */
export async function groupRoleCheck(
  client: SnClient,
  group: Named & { readonly parent: string },
): Promise<GroupRoleCheck> {
  let current: { sysId: string; name: string; parent: string } = group;
  const seen = new Set<string>();
  for (let depth = 0; depth < MAX_PARENT_DEPTH; depth++) {
    seen.add(current.sysId);
    const { records } = await listRecords(client, 'sys_group_has_role', {
      query: `group=${current.sysId}`,
      fields: ['sys_id'],
      limit: 1,
    });
    if (records.length > 0) return { carriesRoles: true, via: current.name };
    if (current.parent === '' || seen.has(current.parent)) return { carriesRoles: false };
    const { records: up } = await listRecords(client, 'sys_user_group', {
      query: `sys_id=${current.parent}`,
      fields: ['sys_id', 'name', 'parent'],
      limit: 1,
    });
    const row = up[0] as Record<string, unknown> | undefined;
    if (row === undefined) return { carriesRoles: false };
    current = { sysId: text(row['sys_id']), name: text(row['name']), parent: text(row['parent']) };
  }
  return {
    carriesRoles: true,
    failedClosed: `the parent chain is deeper than ${MAX_PARENT_DEPTH} groups`,
  };
}

/** The tier a membership change needs: `write`, or `elevated` when the group carries roles. */
export function membershipTier(check: GroupRoleCheck): Tier {
  return check.carriesRoles ? 'elevated' : 'write';
}
