/**
 * PDI check for M13 (SPEC §8.5): the nine change tools through the real `dist/bin.js serve`.
 *
 *   npm run build && npm run pdi:change            # reads only
 *   npm run build && npm run pdi:change -- --writes
 *
 * Host-locked to the owner PDI; credentials from the environment only, never printed. Output has
 * counts, field names and error codes. With `--writes` it creates one normal `[switchboard-verify]`
 * change and one task, starts a conflict check, then deletes both through switchboard's client.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { listRecords } from '../src/sn/paging.js';
import { tableRecordUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify]';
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
    out(`${name} ERROR`, {
      code,
      httpStatus: error['httpStatus'] ?? null,
      message: String(error['message'] ?? '').slice(0, 300),
      hint: error['hint'] ?? null,
    });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data, code };
  }
  return { ok: true, data };
}

const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
const keys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();
/** `both` display mode returns {value, display_value}; this takes the plain value either way. */
const plain = (v: unknown): string => {
  const o = obj(v);
  const raw = 'value' in o ? o['value'] : v;
  return typeof raw === 'string' ? raw : '';
};

async function readChecks(): Promise<void> {
  const search = await call('change_search', { limit: 3 });
  const rows = list(search.data['records']);
  out('change_search', { count: search.data['count'], recordKeys: rows[0] ? keys(rows[0]) : [] });
  const typed = await call('change_search', { type: 'normal', state: 'New', limit: 1 });
  out('change_search type+state', { ok: typed.ok, code: typed.code ?? null });
  const number = plain(rows[0]?.['number']);
  if (number !== '') {
    const get = await call('change_get', { id: number });
    out('change_get', {
      ok: get.ok,
      keys: keys(get.data),
      tasks: obj(get.data['tasks'])['count'] ?? null,
    });
    const next = await call('change_next_states', { id: number });
    out('change_next_states', {
      ok: next.ok,
      code: next.code ?? null,
      shape: typeof next.data['nextStates'],
    });
    const cs = await call('change_conflict_status', { id: number });
    out('change_conflict_status', { ok: cs.ok, code: cs.code ?? null });
  }
  const tpl = await call('change_templates_list', {});
  out('change_templates_list', {
    ok: tpl.ok,
    count: tpl.data['count'] ?? null,
    code: tpl.code ?? null,
  });
  const tplText = await call('change_templates_list', { text: 'a' });
  out('change_templates_list text', { ok: tplText.ok, code: tplText.code ?? null });
}

async function writeChecks(sn: SnClient): Promise<void> {
  let sysId = '';
  try {
    const c = await call('change_create', {
      type: 'normal',
      shortDescription: `${MARK} M13 change`,
      description: 'Created by the M13 PDI check; deleted afterwards.',
    });
    const rec = obj(c.data['record']);
    sysId = plain(rec['sys_id']);
    const number = plain(rec['number']);
    out('change_create', { ok: c.ok, code: c.code ?? null, number, keys: keys(rec) });
    if (sysId === '') return;
    const t = await call('change_task_create', {
      changeId: number,
      shortDescription: `${MARK} task`,
    });
    out('change_task_create', { ok: t.ok, code: t.code ?? null, keys: keys(obj(t.data['task'])) });
    const u = await call('change_update', { id: number, fields: { justification: `${MARK} why` } });
    out('change_update', { ok: u.ok, code: u.code ?? null });
    const cc = await call('change_conflict_check', { id: number });
    out('change_conflict_check bare', { ok: cc.ok, code: cc.code ?? null });
    const ci = await call('table_query', { table: 'cmdb_ci_server', limit: 1, fields: ['sys_id'] });
    const ciId = plain(list(ci.data['records'])[0]?.['sys_id']);
    const fmt = (d: Date): string => d.toISOString().slice(0, 19).replace('T', ' ');
    const start = new Date(Date.now() + 7 * 86_400_000);
    const end = new Date(start.getTime() + 3_600_000);
    const dated = await call('change_update', {
      id: number,
      fields: {
        start_date: fmt(start),
        end_date: fmt(end),
        ...(ciId === '' ? {} : { cmdb_ci: ciId }),
      },
    });
    out('change_update dates+ci', { ok: dated.ok, code: dated.code ?? null, ci: ciId !== '' });
    const cc2 = await call('change_conflict_check', { id: number });
    out('change_conflict_check with dates+ci', { ok: cc2.ok, code: cc2.code ?? null });
    const cs = await call('change_conflict_status', { id: number });
    out('change_conflict_status after', {
      ok: cs.ok,
      code: cs.code ?? null,
      keys: keys(obj(cs.data['conflict'])),
    });
    const get = await call('change_get', { id: number });
    out('change_get after', { tasks: obj(get.data['tasks'])['count'] ?? null });
    const next = await call('change_next_states', { id: number });
    out('change_next_states new change', { ok: next.ok, value: next.data['nextStates'] });
  } finally {
    if (sysId !== '') {
      try {
        // Deleting the change removes its tasks as well.
        const res = await sn.request('DELETE', tableRecordUrl(sn.origin, 'change_request', sysId), {
          kind: 'record',
        });
        out('cleanup delete change_request', { status: res.status });
      } catch (error) {
        out('cleanup delete FAILED', {
          message: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
    for (const table of ['change_request', 'change_task']) {
      const left = await listRecords(sn, table, {
        query: `short_descriptionLIKE${MARK}`,
        fields: ['number'],
        limit: 10,
      });
      out(`leftover ${MARK} ${table}`, { count: left.records.length });
    }
  }
}

async function main(): Promise<number> {
  if (process.env['SN_INSTANCE_URL'] !== ALLOWED_ORIGIN) {
    process.stderr.write(
      'host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent\n',
    );
    return 2;
  }
  // The PDI is a development instance; the write tier is opted in for this run only.
  process.env['SN_ENVIRONMENT'] = 'development';
  process.env['SWITCHBOARD_TIERS'] = WRITES ? 'write' : '';
  process.env['SN_AUTH_MODE'] = 'basic';

  const log = createLogger({ level: 'info' });
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) return 2;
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
  const sn = new SnClient({
    alias: 'pdi',
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--log-level', 'info'],
    env: process.env as Record<string, string>,
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-change', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', { change: names.filter((n) => n.startsWith('change_')).length });
  try {
    await readChecks();
    if (WRITES) await writeChecks(sn);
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
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(
      `pdi-change stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
