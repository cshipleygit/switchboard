/**
 * Identity read tools (SPEC §8.8): `user_search`, `user_get`, `group_search`, `group_get`.
 * Password fields are never returned (the generic shaping redacts them; the fixed field lists
 * here never name one).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { listRecords } from '../../sn/paging.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { queryRecords, resultBase } from '../generic/index.js';
import {
  groupIdInput,
  groupRoleCheck,
  resolveGroup,
  resolveUser,
  text,
  userIdInput,
} from './common.js';

const USER_FIELDS = ['sys_id', 'user_name', 'name', 'email', 'title', 'active', 'department'];
const GROUP_FIELDS = ['sys_id', 'name', 'description', 'active', 'manager', 'parent', 'email'];
const MAX_ROWS = 100;

const activeInput = z
  .boolean()
  .optional()
  .describe('Only active (true) or inactive (false) records.');

const activeQuery = (active: boolean | undefined): string =>
  active === undefined ? '' : `active=${active}`;

export const userSearch = defineTool({
  name: 'user_search',
  title: 'Search users',
  description:
    'Find users by text in name, user_name or email, optionally only active or inactive ones. Returns sys_id, user_name, name, email, title and active. Password fields are never returned. Use user_get for roles and groups.',
  group: 'identity',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().min(1).max(100).optional().describe('Text in the name, user_name or email.'),
    active: activeInput,
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: (args, ctx) => {
    const textQuery =
      args.text === undefined
        ? ''
        : [
            condition('name', 'LIKE', args.text),
            condition('user_name', 'LIKE', args.text),
            condition('email', 'LIKE', args.text),
          ].join('^OR');
    return queryRecords(ctx, {
      table: 'sys_user',
      query: joinAnd(textQuery, activeQuery(args.active)),
      orderBy: { field: 'name' },
      fields: args.fields ?? USER_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
      includeTotal: true,
    });
  },
});

export const groupSearch = defineTool({
  name: 'group_search',
  title: 'Search groups',
  description:
    'Find user groups by text in the name or description, optionally only active or inactive ones. Returns sys_id, name, description, active, manager and parent. Use group_get for members and roles.',
  group: 'identity',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().min(1).max(100).optional().describe('Text in the name or description.'),
    active: activeInput,
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: (args, ctx) => {
    const textQuery =
      args.text === undefined
        ? ''
        : `${condition('name', 'LIKE', args.text)}^OR${condition('description', 'LIKE', args.text)}`;
    return queryRecords(ctx, {
      table: 'sys_user_group',
      query: joinAnd(textQuery, activeQuery(args.active)),
      orderBy: { field: 'name' },
      fields: args.fields ?? GROUP_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
      includeTotal: true,
    });
  },
});

async function rows(
  ctx: ToolContext,
  table: string,
  query: string,
  fields: readonly string[],
): Promise<{ records: Array<Record<string, unknown>>; total: number | undefined }> {
  const client = await ctx.instance.client();
  const list = await listRecords(client, table, { query, fields, limit: MAX_ROWS });
  return { records: list.records as Array<Record<string, unknown>>, total: list.total };
}

export const userGet = defineTool({
  name: 'user_get',
  title: 'Get a user with roles and groups',
  description:
    'Get one user by sys_id or user_name with their active roles (direct or inherited, and where from) and group memberships, up to 100 of each. Password fields are never returned.',
  group: 'identity',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, id: userIdInput }),
  handler: async (args, ctx) => {
    const user = await resolveUser(ctx, args.id, 'id');
    const client = await ctx.instance.client();
    const detail = await listRecords(client, 'sys_user', {
      query: `sys_id=${user.sysId}`,
      fields: [...USER_FIELDS, 'first_name', 'last_name', 'locked_out', 'manager'],
      limit: 1,
    });
    const roles = await rows(ctx, 'sys_user_has_role', `user=${user.sysId}^state=active`, [
      'sys_id',
      'role.name',
      'inherited',
      'granted_by.name',
    ]);
    const groups = await rows(ctx, 'sys_user_grmember', `user=${user.sysId}`, [
      'sys_id',
      'group',
      'group.name',
    ]);
    return {
      ...resultBase(ctx),
      user: detail.records[0] ?? {},
      roles: roles.records.map((r) => ({
        role: text(r['role.name']),
        inherited: text(r['inherited']) === 'true',
        grantedBy: text(r['granted_by.name']),
      })),
      roleCount: roles.total ?? roles.records.length,
      groups: groups.records.map((g) => ({
        sysId: text(g['group']),
        name: text(g['group.name']),
      })),
      groupCount: groups.total ?? groups.records.length,
    };
  },
});

export const groupGet = defineTool({
  name: 'group_get',
  title: 'Get a group with members and roles',
  description:
    'Get one group by sys_id or exact name with its members (up to 100), its own roles, and whether it carries roles through a parent group. A group that carries roles makes membership changes need the elevated tier.',
  group: 'identity',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, id: groupIdInput }),
  handler: async (args, ctx) => {
    const group = await resolveGroup(ctx, args.id, 'id');
    const client = await ctx.instance.client();
    const detail = await listRecords(client, 'sys_user_group', {
      query: `sys_id=${group.sysId}`,
      fields: GROUP_FIELDS,
      limit: 1,
    });
    const members = await rows(ctx, 'sys_user_grmember', `group=${group.sysId}`, [
      'sys_id',
      'user',
      'user.user_name',
      'user.name',
    ]);
    const roles = await rows(ctx, 'sys_group_has_role', `group=${group.sysId}`, [
      'sys_id',
      'role',
      'role.name',
      'inherits',
    ]);
    const check = await groupRoleCheck(client, group);
    return {
      ...resultBase(ctx),
      group: detail.records[0] ?? {},
      members: members.records.map((m) => ({
        sysId: text(m['user']),
        userName: text(m['user.user_name']),
        name: text(m['user.name']),
      })),
      memberCount: members.total ?? members.records.length,
      roles: roles.records.map((r) => ({
        sysId: text(r['role']),
        name: text(r['role.name']),
        inherits: text(r['inherits']) === 'true',
      })),
      carriesRoles: check.carriesRoles,
      ...(check.via === undefined ? {} : { rolesFromGroup: check.via }),
    };
  },
});
