/**
 * Read-only PDI check for M8 (SPEC §4.5, §8.1).
 *
 *   npm run build && npm run pdi:serve
 *
 * Runs ONLY against https://dev437542.service-now.com (hard-coded; anything else exits before
 * any request). Credentials come from the environment (`node --env-file=.env`) and are never
 * printed; neither are the integration user's name, user name or sys_id.
 *
 * 1. One GET for the current user; any failure stops everything (no second login attempt).
 * 2. `sys_dictionary` for `sys_user_has_role`: which fields mark inherited rows.
 * 3. Aggregate counts of the user's `sys_user_has_role` rows, direct vs inherited.
 * 4. Spawns `node dist/bin.js serve` (env mode, stdio) through the SDK client: startup role
 *    discovery runs, then `instance_check` and `permissions_describe` are called.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { readCurrentUser } from '../src/sn/identity.js';
import { listRecords } from '../src/sn/paging.js';
import { statsUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const log = createLogger({ level: 'info' });

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}

async function count(client: SnClient, query: string, groupBy?: string): Promise<unknown> {
  const url = statsUrl(client.origin, 'sys_user_has_role', {
    sysparm_query: query,
    sysparm_count: true,
    ...(groupBy === undefined ? {} : { sysparm_group_by: groupBy }),
  });
  try {
    const res = await client.get<{ result?: unknown }>(url, { retryUnauthorized: false });
    return res.body?.result;
  } catch (err) {
    // Auth failures stop the run; anything else (e.g. an unknown group-by field) is reported.
    if (err instanceof SnError && !['AUTH_FAILED', 'AUTH_REQUIRED'].includes(err.code)) {
      return { error: err.code, httpStatus: err.httpStatus };
    }
    throw err;
  }
}

async function direct(): Promise<boolean> {
  process.env['SN_AUTH_MODE'] = 'basic';
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    log.error('host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent');
    return false;
  }
  const auth = createAuthProvider(
    await resolveAuth(instance.auth, 'default', new SecretResolver()),
    {
      alias: 'pdi',
      origin: instance.url,
      environment: instance.environment,
      timeouts: instance.timeouts,
      logger: log,
    },
  );
  const client = new SnClient({
    alias: 'pdi',
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });

  const user = await readCurrentUser(client, { retryUnauthorized: false });
  out('current user resolved', true);

  const dict = await listRecords(client, 'sys_dictionary', {
    query: 'name=sys_user_has_role^elementISNOTEMPTY',
    fields: ['element', 'internal_type'],
    limit: 100,
  });
  out(
    'sys_user_has_role fields',
    dict.records.map((r) => `${String(r['element'])}:${String(r['internal_type'])}`).sort(),
  );

  const q = `user=${user.sysId}`;
  out('role rows total', await count(client, q));
  out('role rows by inherited', await count(client, q, 'inherited'));
  out('role rows with granted_by set', await count(client, `${q}^granted_byISNOTEMPTY`));
  out('role rows by state', await count(client, q, 'state'));
  return true;
}

async function viaServer(): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--log-level', 'info'],
    env: process.env as Record<string, string>,
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  const client = new Client(
    { name: 'pdi-serve', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());

  const check = await client.callTool({ name: 'instance_check', arguments: {} });
  const c = check.structuredContent as Record<string, unknown>;
  if (check.isError === true) {
    out('instance_check error', (c['error'] as Record<string, unknown>)['code']);
  } else {
    const user = c['user'] as Record<string, unknown>;
    out('instance_check', {
      instance: c['instance'],
      environment: c['environment'],
      identity: c['identity'],
      userFieldsPresent: Object.fromEntries(
        Object.entries(user).map(([k, v]) => [k, typeof v === 'string' && v !== '']),
      ),
      roles: c['roles'],
      roleCount: c['roleCount'],
      rolesTruncated: c['rolesTruncated'],
      roundTripMs: c['roundTripMs'],
    });
  }
  const describe = await client.callTool({ name: 'permissions_describe', arguments: {} });
  const d = describe.structuredContent as { instances: Array<Record<string, unknown>> };
  out(
    'permissions_describe roles',
    d.instances.map((i) => i['roles']),
  );
  await client.close();

  // Only the message names and reasons of the server's own log lines (no field values).
  for (const line of serverLog.join('').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line) as Record<string, unknown>;
      if (rec['audit'] === true) out('server audit', [rec['tool'], rec['outcome']]);
      else out('server log', [rec['level'], rec['msg'], rec['reason'] ?? null]);
    } catch {
      out('server log (non-JSON line)', line.length);
    }
  }
}

async function main(): Promise<number> {
  if (!(await direct())) return 2;
  await viaServer();
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('pdi-serve stopped', {
        code: err.code,
        message: err.message,
        httpStatus: err.httpStatus,
        snError: err.snError,
      });
    } else {
      log.error('pdi-serve crashed', { err });
    }
    process.exitCode = 1;
  },
);
