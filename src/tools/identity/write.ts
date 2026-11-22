/**
 * Identity write tools (SPEC §8.8): `group_member_add`, `group_member_remove`, `role_grant`,
 * `role_revoke`. Membership changes are `write` for a group without roles and `elevated` for
 * a group that carries any (SPEC §6.1), decided per call. Role grants and revokes are always
 * `elevated` and always confirmed (SPEC §6.5).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { assertTiers } from '../../permissions/tiers.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { resultBase } from '../generic/index.js';
import {
  groupIdInput,
  groupRoleCheck,
  membershipTier,
  resolveGroup,
  resolveRole,
  resolveUser,
  roleInput,
  text,
  userIdInput,
} from './common.js';

const created = (body: unknown): string => {
  const result = (body as { result?: unknown } | null | undefined)?.result;
  return result !== null && typeof result === 'object'
    ? text((result as Record<string, unknown>)['sys_id'])
    : '';
};

const POST_PARAMS = { sysparm_fields: 'sys_id', sysparm_exclude_reference_link: true };

export const groupMemberAdd = defineTool({
  name: 'group_member_add',
  title: 'Add a user to a group',
  description:
    'Add a user to a group. Needs the write tier for a group without roles, but the elevated tier when the group (or a parent group) carries any role, because the user then gains those roles. Does nothing if already a member.',
  group: 'identity',
  tier: 'write',
  inputSchema: z.object({ instance: instanceInput, groupId: groupIdInput, userId: userIdInput }),
  summary: (args) => ({
    action: 'Add a user to a group',
    target: `group ${args.groupId}`,
    changes: [
      `add ${args.userId}`,
      'if the group carries roles the user gains them (needs the elevated tier)',
    ],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const group = await resolveGroup(ctx, args.groupId, 'groupId');
    const user = await resolveUser(ctx, args.userId, 'userId');
    const check = await groupRoleCheck(client, group);
    const tier = membershipTier(check);
    // The static `write` gate (and any confirmation) already ran; a group with roles adds `elevated`.
    assertTiers(ctx.instance.tierState, [tier]);

    const existing = await listRecords(client, 'sys_user_grmember', {
      query: `group=${group.sysId}^user=${user.sysId}`,
      fields: ['sys_id'],
      limit: 1,
    });
    if (existing.records.length > 0) {
      return {
        ...resultBase(ctx),
        added: false,
        alreadyMember: true,
        group: group.name,
        user: user.userName,
        tier,
      };
    }
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      tableUrl(client.origin, 'sys_user_grmember', POST_PARAMS),
      { body: { json: { group: group.sysId, user: user.sysId } } },
    );
    return {
      ...resultBase(ctx),
      added: true,
      membershipSysId: created(res.body),
      group: group.name,
      user: user.userName,
      tier,
    };
  },
});

export const groupMemberRemove = defineTool({
  name: 'group_member_remove',
  title: 'Remove a user from a group',
  description:
    'Remove a user from a group. Needs the write tier for a group without roles, the elevated tier when the group (or a parent) carries roles (the user loses them).',
  group: 'identity',
  tier: 'write',
  alwaysConfirm: true,
  inputSchema: z.object({ instance: instanceInput, groupId: groupIdInput, userId: userIdInput }),
  summary: (args) => ({
    action: 'Remove a user from a group',
    target: `group ${args.groupId}`,
    changes: [
      `remove ${args.userId}`,
      'if the group carries roles the user loses them (needs the elevated tier)',
    ],
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const group = await resolveGroup(ctx, args.groupId, 'groupId');
    const user = await resolveUser(ctx, args.userId, 'userId');
    const check = await groupRoleCheck(client, group);
    const tier = membershipTier(check);
    // The static `write` gate and the confirmation already ran; a group with roles adds `elevated`.
    assertTiers(ctx.instance.tierState, [tier]);
    const member = await listRecords(client, 'sys_user_grmember', {
      query: `group=${group.sysId}^user=${user.sysId}`,
      fields: ['sys_id'],
      limit: 2,
    });
    if (member.records.length === 0) {
      throw new SnError('NOT_FOUND', `${user.userName} is not a member of ${group.name}`);
    }
    for (const row of member.records) {
      await client.request(
        'DELETE',
        tableRecordUrl(client.origin, 'sys_user_grmember', text(row['sys_id'])),
        { kind: 'record' },
      );
    }
    return { ...resultBase(ctx), removed: true, group: group.name, user: user.userName, tier };
  },
});

export const roleGrant = defineTool({
  name: 'role_grant',
  title: 'Grant a role to a user',
  description:
    'Grant a role directly to a user (name or sys_id). Elevated tier. Always needs confirmation. Does nothing if the user already holds the role directly.',
  group: 'identity',
  tier: 'elevated',
  alwaysConfirm: true,
  inputSchema: z.object({ instance: instanceInput, userId: userIdInput, role: roleInput }),
  summary: (args) => ({
    action: 'Grant a role to a user',
    target: `user ${args.userId}`,
    changes: [`grant role ${args.role}`],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const user = await resolveUser(ctx, args.userId, 'userId');
    const role = await resolveRole(ctx, args.role, 'role');
    const direct = await listRecords(client, 'sys_user_has_role', {
      query: `user=${user.sysId}^role=${role.sysId}^inherited=false`,
      fields: ['sys_id'],
      limit: 1,
    });
    if (direct.records.length > 0) {
      return {
        ...resultBase(ctx),
        granted: false,
        alreadyGranted: true,
        user: user.userName,
        role: role.name,
      };
    }
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      tableUrl(client.origin, 'sys_user_has_role', POST_PARAMS),
      { body: { json: { user: user.sysId, role: role.sysId } } },
    );
    return {
      ...resultBase(ctx),
      granted: true,
      grantSysId: created(res.body),
      user: user.userName,
      role: role.name,
    };
  },
});

export const roleRevoke = defineTool({
  name: 'role_revoke',
  title: 'Revoke a directly granted role',
  description:
    'Remove a role granted directly to a user. A role the user only inherits (from a group or a containing role) cannot be revoked here: the error names the source. Elevated tier. Always needs confirmation.',
  group: 'identity',
  tier: 'elevated',
  alwaysConfirm: true,
  inputSchema: z.object({ instance: instanceInput, userId: userIdInput, role: roleInput }),
  summary: (args) => ({
    action: 'Revoke a role from a user',
    target: `user ${args.userId}`,
    changes: [`revoke role ${args.role}`],
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const user = await resolveUser(ctx, args.userId, 'userId');
    const role = await resolveRole(ctx, args.role, 'role');
    const found = await listRecords(client, 'sys_user_has_role', {
      query: `user=${user.sysId}^role=${role.sysId}`,
      fields: ['sys_id', 'inherited', 'granted_by.name'],
      limit: 50,
    });
    const rows = found.records as Array<Record<string, unknown>>;
    const direct = rows.filter((r) => text(r['inherited']) !== 'true');
    if (direct.length === 0) {
      if (rows.length === 0) {
        throw new SnError('NOT_FOUND', `${user.userName} does not hold the role ${role.name}`);
      }
      const sources = [
        ...new Set(rows.map((r) => text(r['granted_by.name'])).filter((s) => s !== '')),
      ];
      throw new SnError(
        'VALIDATION_ERROR',
        `role: ${user.userName} only inherits ${role.name}${
          sources.length > 0 ? ` (from ${sources.join(', ')})` : ''
        }`,
        {
          hint: 'Remove the user from that group or revoke the containing role instead.',
          data: { argument: 'role', sources },
        },
      );
    }
    for (const row of direct) {
      await client.request(
        'DELETE',
        tableRecordUrl(client.origin, 'sys_user_has_role', text(row['sys_id'])),
        { kind: 'record' },
      );
    }
    return {
      ...resultBase(ctx),
      revoked: true,
      user: user.userName,
      role: role.name,
      stillInherited: rows.length > direct.length,
    };
  },
});
