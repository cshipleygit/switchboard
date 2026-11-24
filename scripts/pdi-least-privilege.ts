/**
 * Least-privilege PDI check for M26 (SPEC §15.3): a non-admin user, signed in with per-user OAuth,
 * through the real `dist/bin.js serve` over stdio.
 *
 *   node dist/bin.js login <alias> --config <file> --no-browser   # the owner signs in first
 *   npm run build && npx tsc -p tsconfig.scripts.json
 *   node --env-file=.env build/scripts/pdi-least-privilege.js --config <file>
 *
 * Host-locked: the config file must name only the owner PDI (https://dev437542.service-now.com),
 * in `oauth_user` mode; anything else exits before the server starts. It stops at once if the
 * signed-in user holds `admin`, and after the first authentication failure.
 *
 * Checks, with every tier enabled in the config:
 * 1. `tools/list` omits tools whose `requiredRoles` the user lacks; `permissions_describe` lists
 *    them as `missing_role`; calling one directly fails.
 * 2. Writes the user's roles don't allow fail with `SN_FORBIDDEN` from ServiceNow: a generic
 *    `table_create` on `sys_user_group` and on `sys_script_include` (`[switchboard-verify]` names).
 *    If one is created anyway it is deleted at once and the check fails.
 * 3. A read the user's ACLs deny (`sys_properties`) returns `SN_FORBIDDEN` or no rows.
 * Output lists codes, counts and tool names only; no record values, user names or sys_ids.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { readFileSync } from 'node:fs';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M26 least privilege';

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}

interface Outcome {
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
  readonly code?: string;
}

let client: Client;
let failures = 0;

function check(label: string, pass: boolean, detail: unknown): void {
  if (!pass) failures++;
  out(`${pass ? 'PASS' : 'FAIL'} ${label}`, detail);
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<Outcome> {
  let res;
  try {
    res = await client.callTool({ name, arguments: args });
  } catch (err) {
    return {
      ok: false,
      data: {},
      code: `PROTOCOL:${err instanceof Error ? err.message : 'error'}`,
    };
  }
  const data = (res.structuredContent ?? {}) as Record<string, unknown>;
  if (res.isError === true) {
    const error = (data['error'] ?? {}) as Record<string, unknown>;
    const code = typeof error['code'] === 'string' ? error['code'] : 'TOOL_ERROR';
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data, code };
  }
  return { ok: true, data };
}

/** Deletes a record that should never have been created (confirmation via the token path). */
async function remove(table: string, sysId: string): Promise<void> {
  const first = await call('table_delete', { table, sysId });
  const token = first.data['confirmToken'];
  const done =
    typeof token === 'string'
      ? await call('table_delete', { table, sysId, confirmToken: token })
      : first;
  out(`cleanup ${table}`, { ok: done.ok, code: done.code ?? null });
}

async function refusedWrite(table: string, fields: Record<string, string>): Promise<void> {
  const res = await call('table_create', { table, fields });
  if (res.ok) {
    const sysId = res.data['sysId'];
    check(`table_create ${table} refused`, false, { created: true });
    if (typeof sysId === 'string') await remove(table, sysId);
    return;
  }
  check(`table_create ${table} refused by ServiceNow`, res.code === 'SN_FORBIDDEN', {
    code: res.code,
  });
}

async function run(): Promise<void> {
  const me = await call('instance_check', {});
  const names = Array.isArray(me.data['roles']) ? (me.data['roles'] as string[]) : [];
  out('instance_check', { ok: me.ok, code: me.code ?? null, roleCount: names.length });
  if (!me.ok) throw new Error('instance_check failed: stopping');
  if (names.includes('admin'))
    throw new Error('the signed-in user holds admin: pick a non-admin user');
  out('roles', names.sort());

  // 1. Role-aware tool list.
  const listed = new Set((await client.listTools()).tools.map((t) => t.name));
  const described = await call('permissions_describe', {});
  const hidden = Array.isArray(described.data['hiddenTools'])
    ? (described.data['hiddenTools'] as Array<Record<string, unknown>>)
    : [];
  const missingRole = hidden
    .filter((h) => h['reason'] === 'missing_role')
    .map((h) => String(h['name']));
  out('tools', { listed: listed.size, hidden: hidden.length, missingRole: missingRole.length });
  out('missing_role tools', missingRole.sort());
  check('some tools are hidden for missing roles', missingRole.length > 0, missingRole.length);
  check(
    'no missing_role tool is listed',
    missingRole.every((n) => !listed.has(n)),
    missingRole.filter((n) => listed.has(n)),
  );
  if (missingRole[0] !== undefined) {
    const direct = await call(missingRole[0], {});
    check(`calling hidden ${missingRole[0]} fails`, !direct.ok, { code: direct.code ?? null });
  }

  // 2. Writes the user's roles don't allow, with every tier enabled.
  await refusedWrite('sys_user_group', { name: MARK, description: MARK });
  await refusedWrite('sys_script_include', { name: 'switchboardVerifyM26', script: '// ' + MARK });

  // 3. A read the user's ACLs deny.
  const props = await call('table_query', { table: 'sys_properties', limit: 1, fields: ['name'] });
  const count = typeof props.data['count'] === 'number' ? props.data['count'] : null;
  check(
    'sys_properties read denied (SN_FORBIDDEN or no rows)',
    props.code === 'SN_FORBIDDEN' || count === 0,
    {
      code: props.code ?? null,
      count,
    },
  );
}

async function main(): Promise<number> {
  const i = process.argv.indexOf('--config');
  const configPath = i === -1 ? undefined : process.argv[i + 1];
  if (configPath === undefined) {
    process.stderr.write('usage: pdi-least-privilege --config <file>\n');
    return 2;
  }
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as {
    instances?: Record<string, { url?: string; auth?: { mode?: string } }>;
  };
  const instances = Object.values(config.instances ?? {});
  if (
    instances.length === 0 ||
    !instances.every((x) => x.url === ALLOWED_ORIGIN && x.auth?.mode === 'oauth_user')
  ) {
    process.stderr.write(
      'host check failed: the config must name only the owner PDI in oauth_user mode; nothing was sent\n',
    );
    return 2;
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--config', configPath, '--log-level', 'warn'],
    env: process.env as Record<string, string>,
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-least-privilege', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  try {
    await run();
  } finally {
    await client.close();
    for (const line of serverLog.join('').split('\n')) {
      if (line.trim() === '') continue;
      try {
        const rec = JSON.parse(line) as Record<string, unknown>;
        if (rec['level'] === 'warn' || rec['level'] === 'error')
          out('server log', [rec['level'], rec['msg']]);
      } catch {
        out('server log (non-JSON line)', line.length);
      }
    }
  }
  out('result', failures === 0 ? 'all checks passed' : `${failures} check(s) failed`);
  return failures === 0 ? 0 : 1;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(
      `pdi-least-privilege stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
