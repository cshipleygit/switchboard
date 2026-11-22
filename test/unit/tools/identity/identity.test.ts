import { afterEach, describe, expect, it } from 'vitest';
import {
  createCmdbEnv,
  json,
  queryOf,
  writesOf,
  type CmdbEnv,
  type Handler,
} from '../../../helpers/cmdb.js';

const USER = 'a'.repeat(32);
const PLAIN = 'b'.repeat(32);
const ROLE_GROUP = 'c'.repeat(32);
const CHILD = 'd'.repeat(32);
const ROLE = 'e'.repeat(32);
const MEMBER = 'f'.repeat(32);
const GRANT = '1'.repeat(32);
const INHERITED = '2'.repeat(32);

interface World {
  /** Memberships that exist as `group:user`. */
  members: Set<string>;
  /** Rows of sys_user_has_role for USER + ROLE. */
  grants: Array<{ sys_id: string; inherited: string; 'granted_by.name': string }>;
}

const GROUPS: Record<string, { name: string; parent: string }> = {
  [PLAIN]: { name: 'Plain team', parent: '' },
  [ROLE_GROUP]: { name: 'Role team', parent: '' },
  [CHILD]: { name: 'Child team', parent: ROLE_GROUP },
};

function directory(world: World): Handler {
  return ({ method, url }) => {
    const q = queryOf(url);
    const path = url.pathname.replace('/api/now/table/', '');
    if (method === 'POST' && path === 'sys_user_grmember') {
      return json({ result: { sys_id: MEMBER } });
    }
    if (method === 'POST' && path === 'sys_user_has_role')
      return json({ result: { sys_id: GRANT } });
    if (path === 'sys_db_object') {
      const name = /^name=(.+)$/.exec(q)?.[1];
      return json({ result: name === undefined ? [] : [{ name, 'super_class.name': '' }] });
    }
    if (method === 'DELETE') return { status: 204, body: undefined };
    if (path === 'sys_user') {
      if (q.includes(`sys_id=${USER}`) || q.includes('user_name=abel.tuter')) {
        return json({
          result: [
            { sys_id: USER, user_name: 'abel.tuter', name: 'Abel Tuter', email: 'a@example.com' },
          ],
        });
      }
      if (q.includes('LIKE')) {
        return json({ result: [{ sys_id: USER, user_name: 'abel.tuter' }] });
      }
      return json({ result: [] });
    }
    if (path === 'sys_user_group') {
      const id = /sys_id=([0-9a-f]{32})/.exec(q)?.[1];
      const byName = /name=([^^]+)$/.exec(q)?.[1];
      const hit = Object.entries(GROUPS).find(
        ([sysId, g]) => sysId === id || (byName !== undefined && g.name === byName),
      );
      if (hit === undefined) return json({ result: [] });
      return json({ result: [{ sys_id: hit[0], name: hit[1].name, parent: hit[1].parent }] });
    }
    if (path === 'sys_group_has_role') {
      return json({
        result:
          q === `group=${ROLE_GROUP}` ? [{ sys_id: 'x', role: ROLE, 'role.name': 'itil' }] : [],
      });
    }
    if (path === 'sys_user_grmember') {
      const m = /group=([0-9a-f]{32})\^user=([0-9a-f]{32})/.exec(q);
      if (m !== null) {
        return json({ result: world.members.has(`${m[1]}:${m[2]}`) ? [{ sys_id: MEMBER }] : [] });
      }
      return json({
        result: [
          { sys_id: MEMBER, user: PLAIN, 'user.user_name': 'abel.tuter', 'user.name': 'Abel' },
        ],
      });
    }
    if (path === 'sys_user_role') {
      return json({
        result:
          q.includes('name=itil') || q.includes(`sys_id=${ROLE}`)
            ? [{ sys_id: ROLE, name: 'itil' }]
            : [],
      });
    }
    if (path === 'sys_user_has_role') {
      if (q.includes(`role=${ROLE}`)) return json({ result: world.grants });
      return json({
        result: [
          { sys_id: GRANT, 'role.name': 'itil', inherited: 'true', 'granted_by.name': 'Role team' },
        ],
      });
    }
    return undefined;
  };
}

let env: CmdbEnv;
let world: World;

async function start(tiers: string[], environment: 'development' | 'production' = 'development') {
  world = { members: new Set(), grants: [] };
  env = await createCmdbEnv({ profiles: ['standard'], tiers, environment });
  env.on(directory(world));
}

afterEach(async () => {
  await env.close();
});

describe('read tools', () => {
  it('user_search and group_search build text queries', async () => {
    await start([]);
    const r = await env.call('user_search', { text: 'abel', active: true });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(1);
    const get = env.requests.find((x) => x.url.pathname.endsWith('/sys_user'));
    expect(queryOf(get!.url)).toContain(
      'nameLIKEabel^ORuser_nameLIKEabel^ORemailLIKEabel^active=true',
    );
    const g = await env.call('group_search', { text: 'team' });
    expect(g.isError).toBe(false);
  });

  it('user_get returns roles and groups; unknown user is REFERENCE_NOT_FOUND', async () => {
    await start([]);
    const r = await env.call('user_get', { id: 'abel.tuter' });
    expect(r.isError).toBe(false);
    expect(r.data['roles']).toEqual([{ role: 'itil', inherited: true, grantedBy: 'Role team' }]);
    expect(JSON.stringify(r.data)).not.toContain('password');
    const err = await env.error('user_get', { id: 'nobody' });
    expect(err['code']).toBe('REFERENCE_NOT_FOUND');
  });

  it('group_get reports members, roles and role inheritance from a parent', async () => {
    await start([]);
    const own = await env.call('group_get', { id: ROLE_GROUP });
    expect(own.data['carriesRoles']).toBe(true);
    expect(own.data['roles']).toHaveLength(1);
    const child = await env.call('group_get', { id: 'Child team' });
    expect(child.data['carriesRoles']).toBe(true);
    expect(child.data['rolesFromGroup']).toBe('Role team');
    const plain = await env.call('group_get', { id: PLAIN });
    expect(plain.data['carriesRoles']).toBe(false);
    const err = await env.error('group_get', { id: 'No such group' });
    expect(err['code']).toBe('REFERENCE_NOT_FOUND');
  });
});

describe('group_member_add: write versus elevated', () => {
  it('adds to a role-less group with the write tier', async () => {
    await start(['write']);
    const r = await env.call('group_member_add', { groupId: PLAIN, userId: 'abel.tuter' });
    expect(r.isError).toBe(false);
    expect(r.data['added']).toBe(true);
    expect(r.data['tier']).toBe('write');
    const post = writesOf(env)[0]!;
    expect(post.method).toBe('POST');
    expect(post.body).toEqual({ group: PLAIN, user: USER });
  });

  it('refuses a group that carries roles without the elevated tier', async () => {
    await start(['write']);
    const err = await env.error('group_member_add', { groupId: ROLE_GROUP, userId: USER });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(writesOf(env)).toEqual([]);
  });

  it('treats a child of a role-carrying group as elevated', async () => {
    await start(['write']);
    const err = await env.error('group_member_add', { groupId: CHILD, userId: USER });
    expect(err['code']).toBe('TIER_DISABLED');
  });

  it('adds to a role-carrying group with the elevated tier', async () => {
    await start(['write', 'elevated']);
    const r = await env.call('group_member_add', { groupId: ROLE_GROUP, userId: USER });
    expect(r.data['added']).toBe(true);
    expect(r.data['tier']).toBe('elevated');
  });

  it('does nothing when the user is already a member', async () => {
    await start(['write']);
    world.members.add(`${PLAIN}:${USER}`);
    const r = await env.call('group_member_add', { groupId: PLAIN, userId: USER });
    expect(r.data['alreadyMember']).toBe(true);
    expect(writesOf(env)).toEqual([]);
  });

  it('asks for confirmation on production', async () => {
    await start(['write'], 'production');
    const r = await env.call('group_member_add', { groupId: PLAIN, userId: USER });
    expect(JSON.stringify(r.data)).toContain('confirmation_required');
    expect(writesOf(env)).toEqual([]);
  });
});

describe('group_member_remove', () => {
  it('confirms, then deletes the membership', async () => {
    await start(['write']);
    world.members.add(`${PLAIN}:${USER}`);
    const args = { groupId: PLAIN, userId: USER };
    const first = await env.call('group_member_remove', args);
    expect(first.data['status']).toBe('confirmation_required');
    expect(writesOf(env)).toEqual([]);
    const done = await env.call('group_member_remove', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data['removed']).toBe(true);
    expect(writesOf(env).map((w) => w.method)).toEqual(['DELETE']);
  });

  it('is NOT_FOUND for a non-member, and TIER_DISABLED for a role group without elevated', async () => {
    await start(['write']);
    const confirmed = async (groupId: string): Promise<Record<string, unknown>> => {
      const args = { groupId, userId: USER };
      const first = await env.call('group_member_remove', args);
      return env.error('group_member_remove', {
        ...args,
        confirmToken: first.data['confirmToken'],
      });
    };
    expect((await confirmed(PLAIN))['code']).toBe('NOT_FOUND');
    expect((await confirmed(ROLE_GROUP))['code']).toBe('TIER_DISABLED');
    expect(writesOf(env)).toEqual([]);
  });
});

describe('role_grant and role_revoke', () => {
  it('role tools are not offered without the elevated tier', async () => {
    await start(['write']);
    const names = (await env.harness.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('group_member_add');
    expect(names).not.toContain('role_grant');
    expect(names).not.toContain('role_revoke');
  });

  it('grant is always confirmed, then posts the grant', async () => {
    await start(['write', 'elevated']);
    const args = { userId: USER, role: 'itil' };
    const first = await env.call('role_grant', args);
    expect(first.data['status']).toBe('confirmation_required');
    expect(writesOf(env)).toEqual([]);
    const done = await env.call('role_grant', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data['granted']).toBe(true);
    expect(writesOf(env)[0]!.body).toEqual({ user: USER, role: ROLE });
  });

  it('grant does nothing when the role is already granted directly', async () => {
    await start(['elevated']);
    world.grants.push({ sys_id: GRANT, inherited: 'false', 'granted_by.name': '' });
    const args = { userId: USER, role: 'itil' };
    const first = await env.call('role_grant', args);
    const done = await env.call('role_grant', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data['alreadyGranted']).toBe(true);
    expect(writesOf(env)).toEqual([]);
  });

  it('grant reports an unknown role', async () => {
    await start(['elevated']);
    const args = { userId: USER, role: 'no_such_role' };
    const first = await env.call('role_grant', args);
    const err = await env.error('role_grant', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(err['code']).toBe('REFERENCE_NOT_FOUND');
  });

  it('revoke deletes the direct grant after confirmation', async () => {
    await start(['elevated']);
    world.grants.push({ sys_id: GRANT, inherited: 'false', 'granted_by.name': '' });
    const args = { userId: USER, role: 'itil' };
    const first = await env.call('role_revoke', args);
    expect(first.data['status']).toBe('confirmation_required');
    const done = await env.call('role_revoke', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(done.data['revoked']).toBe(true);
    expect(writesOf(env).map((w) => w.method)).toEqual(['DELETE']);
  });

  it('revoke of an inherited-only role is a VALIDATION_ERROR naming the source', async () => {
    await start(['elevated']);
    world.grants.push({ sys_id: INHERITED, inherited: 'true', 'granted_by.name': 'Role team' });
    const args = { userId: USER, role: 'itil' };
    const first = await env.call('role_revoke', args);
    const err = await env.error('role_revoke', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(String(err['message'])).toContain('Role team');
    expect(writesOf(env)).toEqual([]);
  });

  it('revoke of a role the user does not hold is NOT_FOUND', async () => {
    await start(['elevated']);
    const args = { userId: USER, role: 'itil' };
    const first = await env.call('role_revoke', args);
    const err = await env.error('role_revoke', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(err['code']).toBe('NOT_FOUND');
  });
});
