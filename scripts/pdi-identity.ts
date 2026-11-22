/**
 * PDI check for M15 (SPEC §8.8): the eight identity tools, called through the real
 * `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:identity            # reads only
 *   npm run build && npm run pdi:identity -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names and error
 * codes, no record values. With `--writes` it creates, all prefixed `[switchboard-verify] M15`:
 * one inactive test user (no password), one role-less test group, one test group that carries a
 * harmless role. It adds and removes the user (write tier for the first group, elevated for the
 * second), grants and revokes the role on the user (elevated, confirmed), then deletes
 * everything it made and counts what is left. The run stops after the first authentication
 * failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M15';
const USER_NAME = 'switchboard.verify.m15';
/** A built-in read-only role; granted to an inactive, password-less test user only. */
const ROLE = 'snc_read_only';
const WRITES = process.argv.includes('--writes');

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}

interface Outcome {
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
  readonly code?: string;
}

let client: Client;

async function call(name: string, args: Record<string, unknown> = {}): Promise<Outcome> {
  const res = await client.callTool({ name, arguments: args });
  const data = (res.structuredContent ?? {}) as Record<string, unknown>;
  if (res.isError === true) {
    const error = (data['error'] ?? {}) as Record<string, unknown>;
    const code = typeof error['code'] === 'string' ? error['code'] : 'PROTOCOL_ERROR';
    out(`${name} ERROR`, { code, httpStatus: error['httpStatus'] ?? null });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data, code };
  }
  return { ok: true, data };
}

/** Calls a tool that asks for confirmation, then repeats it with the token (the check is the user). */
async function confirmed(name: string, args: Record<string, unknown>): Promise<Outcome> {
  const first = await call(name, args);
  out(`${name} first call`, { status: first.data['status'] ?? null, code: first.code ?? null });
  if (first.data['status'] !== 'confirmation_required') return first;
  return call(name, { ...args, confirmToken: first.data['confirmToken'] });
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
const keys = (o: unknown): string[] =>
  o !== null && typeof o === 'object' ? Object.keys(o as object).sort() : [];

async function readChecks(): Promise<void> {
  const users = await call('user_search', { active: true, limit: 3 });
  const rows = list(users.data['records']);
  out('user_search', {
    count: users.data['count'],
    total: users.data['total'] ?? null,
    recordKeys: keys(rows[0]),
  });
  const byText = await call('user_search', { text: 'admin', limit: 2 });
  out('user_search text', { count: byText.data['count'] });

  const userId = str(rows[0]?.['sys_id']);
  if (userId !== '') {
    const get = await call('user_get', { id: userId });
    const roles = list(get.data['roles']);
    out('user_get', {
      ok: get.ok,
      userKeys: keys(get.data['user']),
      roleCount: get.data['roleCount'],
      directRoles: roles.filter((r) => r['inherited'] === false).length,
      groupCount: get.data['groupCount'],
      anyPasswordKey: keys(get.data['user']).some((k) => k.includes('password')),
    });
  }
  const missing = await call('user_get', { id: 'switchboard.no.such.user' });
  out('user_get unknown', { code: missing.code ?? null });

  const groups = await call('group_search', { active: true, limit: 3 });
  const grows = list(groups.data['records']);
  out('group_search', { count: groups.data['count'], recordKeys: keys(grows[0]) });
  const groupId = str(grows[0]?.['sys_id']);
  if (groupId !== '') {
    const get = await call('group_get', { id: groupId });
    out('group_get', {
      ok: get.ok,
      memberCount: get.data['memberCount'],
      roleCount: list(get.data['roles']).length,
      carriesRoles: get.data['carriesRoles'],
    });
  }
}

async function make(table: string, fields: Record<string, unknown>): Promise<string> {
  const r = await call('table_create', { table, fields });
  return str(r.data['sysId']);
}

async function writeChecks(): Promise<void> {
  const plainGroup = await make('sys_user_group', {
    name: `${MARK} plain`,
    description: 'M15 PDI check; deleted afterwards.',
  });
  const roleGroup = await make('sys_user_group', {
    name: `${MARK} with role`,
    description: 'M15 PDI check; deleted afterwards.',
  });
  const user = await make('sys_user', { user_name: USER_NAME, first_name: MARK, active: false });
  out('fixtures created', {
    plainGroup: plainGroup !== '',
    roleGroup: roleGroup !== '',
    user: user !== '',
  });
  if (plainGroup === '' || roleGroup === '' || user === '') return;

  const role = await call('table_query', {
    table: 'sys_user_role',
    query: `name=${ROLE}`,
    fields: ['sys_id'],
    limit: 1,
  });
  const roleId = str(list(role.data['records'])[0]?.['sys_id']);
  out('harmless role found', { found: roleId !== '' });
  if (roleId === '') return;
  const link = await call('table_create', {
    table: 'sys_group_has_role',
    fields: { group: roleGroup, role: roleId },
  });
  out('role attached to second group', { ok: link.ok, code: link.code ?? null });

  // Role-less group: write tier.
  const add = await call('group_member_add', { groupId: plainGroup, userId: USER_NAME });
  out('group_member_add (role-less)', {
    ok: add.ok,
    added: add.data['added'],
    tier: add.data['tier'],
  });
  const again = await call('group_member_add', { groupId: plainGroup, userId: USER_NAME });
  out('group_member_add again', { alreadyMember: again.data['alreadyMember'] ?? null });
  const gGet = await call('group_get', { id: plainGroup });
  out('group_get after add', {
    memberCount: gGet.data['memberCount'],
    carriesRoles: gGet.data['carriesRoles'],
  });
  const rm = await confirmed('group_member_remove', { groupId: plainGroup, userId: USER_NAME });
  out('group_member_remove (role-less)', { ok: rm.ok, tier: rm.data['tier'] });

  // Group with a role: elevated tier.
  const addR = await call('group_member_add', { groupId: roleGroup, userId: USER_NAME });
  out('group_member_add (role group)', {
    ok: addR.ok,
    tier: addR.data['tier'],
    code: addR.code ?? null,
  });
  const gr = await call('group_get', { id: roleGroup });
  out('group_get role group', {
    carriesRoles: gr.data['carriesRoles'],
    roleCount: list(gr.data['roles']).length,
  });
  const uGet = await call('user_get', { id: USER_NAME });
  out('user_get via role group', {
    inheritedRole: list(uGet.data['roles']).some(
      (r) => r['role'] === ROLE && r['inherited'] === true,
    ),
  });
  const revokeInherited = await confirmed('role_revoke', { userId: USER_NAME, role: ROLE });
  out('role_revoke inherited-only', { ok: revokeInherited.ok, code: revokeInherited.code ?? null });
  const rmR = await confirmed('group_member_remove', { groupId: roleGroup, userId: USER_NAME });
  out('group_member_remove (role group)', { ok: rmR.ok, tier: rmR.data['tier'] });

  // Direct role grant: elevated, confirmed.
  const grant = await confirmed('role_grant', { userId: USER_NAME, role: ROLE });
  out('role_grant', { ok: grant.ok, granted: grant.data['granted'] });
  const grantAgain = await confirmed('role_grant', { userId: USER_NAME, role: ROLE });
  out('role_grant again', { alreadyGranted: grantAgain.data['alreadyGranted'] ?? null });
  const withRole = await call('user_get', { id: USER_NAME });
  out('user_get after grant', {
    directRole: list(withRole.data['roles']).some(
      (r) => r['role'] === ROLE && r['inherited'] === false,
    ),
  });
  const revoke = await confirmed('role_revoke', { userId: USER_NAME, role: ROLE });
  out('role_revoke', { ok: revoke.ok, revoked: revoke.data['revoked'] });
  const after = await call('user_get', { id: USER_NAME });
  out('user_get after revoke', {
    roleLeft: list(after.data['roles']).some((r) => r['role'] === ROLE),
  });
}

async function cleanup(): Promise<void> {
  if (!WRITES) return;
  const groups = await call('table_query', {
    table: 'sys_user_group',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
  });
  const users = await call('table_query', {
    table: 'sys_user',
    query: `user_name=${USER_NAME}`,
    fields: ['sys_id'],
  });
  const groupIds = list(groups.data['records']).map((r) => str(r['sys_id']));
  const userIds = list(users.data['records']).map((r) => str(r['sys_id']));
  const dependants: Array<[string, string]> = [
    ...userIds.map((id): [string, string] => ['sys_user_has_role', `user=${id}`]),
    ...userIds.map((id): [string, string] => ['sys_user_grmember', `user=${id}`]),
    ...groupIds.map((id): [string, string] => ['sys_group_has_role', `group=${id}`]),
    ...groupIds.map((id): [string, string] => ['sys_user_grmember', `group=${id}`]),
  ];
  for (const [table, query] of dependants) {
    const rows = await call('table_query', { table, query, fields: ['sys_id'] });
    for (const row of list(rows.data['records'])) {
      const r = await confirmed('table_delete', { table, sysId: str(row['sys_id']) });
      out(`cleanup ${table}`, { ok: r.ok, code: r.code ?? null });
    }
  }
  for (const [table, ids] of [
    ['sys_user_group', groupIds],
    ['sys_user', userIds],
  ] as const) {
    for (const sysId of ids) {
      const r = await confirmed('table_delete', { table, sysId });
      out(`cleanup ${table}`, { ok: r.ok, code: r.code ?? null });
    }
  }
  const g = await call('table_query', {
    table: 'sys_user_group',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
  });
  const u = await call('table_query', {
    table: 'sys_user',
    query: `user_name=${USER_NAME}`,
    fields: ['sys_id'],
  });
  out(`leftover ${MARK}`, { groups: g.data['count'], users: u.data['count'] });
}

async function main(): Promise<number> {
  if (process.env['SN_INSTANCE_URL'] !== ALLOWED_ORIGIN) {
    process.stderr.write(
      'host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent\n',
    );
    return 2;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--profile', 'admin', '--log-level', 'info'],
    env: {
      ...(process.env as Record<string, string>),
      SN_ENVIRONMENT: 'development',
      SWITCHBOARD_TIERS: WRITES ? 'write,elevated' : '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-identity', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', {
    identity: names.filter((n) => /^(user|group|role)_/.test(n)).sort(),
  });
  try {
    await readChecks();
    if (WRITES) await writeChecks();
  } finally {
    try {
      await cleanup();
    } finally {
      await client.close();
      for (const line of serverLog.join('').split('\n')) {
        if (line.trim() === '') continue;
        try {
          const rec = JSON.parse(line) as Record<string, unknown>;
          if (rec['audit'] === true) out('server audit', [rec['tool'], rec['outcome']]);
          else if (rec['level'] === 'warn' || rec['level'] === 'error')
            out('server log', [rec['level'], rec['msg']]);
        } catch {
          out('server log (non-JSON line)', line.length);
        }
      }
    }
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(
      `pdi-identity stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
