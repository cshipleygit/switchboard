/**
 * PDI check for M12 (SPEC §8.3, §8.4): the eleven incident and problem tools, called through the
 * real `dist/bin.js serve` over stdio, then a clean-up through switchboard's own client.
 *
 *   npm run build && npm run pdi:itsm            # reads only
 *   npm run build && npm run pdi:itsm -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names and error
 * codes, no record values (except the numbers of the `[switchboard-verify]` records this script
 * creates). With `--writes` it creates one test incident and one test problem, adds notes, links,
 * updates, resolves, and deletes both (the delete is clean-up, not a tool: no delete tool exists
 * before M11). The run stops after the first authentication failure.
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
    out(`${name} ERROR`, { code, httpStatus: error['httpStatus'] ?? null });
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

async function readChecks(
  sn: SnClient,
): Promise<{ incidentNumber?: string; problemNumber?: string }> {
  // Decisions log, 2026-11-21: "no language filter on sys_choice; revisit at M12".
  const choices = await listRecords(sn, 'sys_choice', {
    query: 'name=incident^element=state^inactive=false',
    fields: ['value', 'label', 'language'],
    limit: 100,
  });
  const values = choices.records.map((r) => String(r['value']));
  out('sys_choice incident.state languages', {
    rows: values.length,
    distinctValues: new Set(values).size,
    languages: [...new Set(choices.records.map((r) => String(r['language'] ?? '')))],
  });

  const search = await call('incident_search', { limit: 3, active: true });
  const rows = list(search.data['records']);
  out('incident_search', { count: search.data['count'], recordKeys: rows[0] ? keys(rows[0]) : [] });
  const byState = await call('incident_search', { state: 'In Progress', limit: 1 });
  out('incident_search state label', { ok: byState.ok, code: byState.code ?? null });
  const byText = await call('incident_search', {
    text: 'a',
    priority: 1,
    assignedToMe: false,
    limit: 1,
  });
  out('incident_search text+priority', { ok: byText.ok, count: byText.data['count'] ?? null });
  const unknown = await call('incident_search', { state: 'No Such State' });
  out('incident_search unknown state', { code: unknown.code ?? null });

  const number =
    typeof rows[0]?.['number'] === 'string'
      ? (rows[0]['number'] as string)
      : plain(rows[0]?.['number']);
  if (number !== '') {
    const get = await call('incident_get', { id: number });
    out('incident_get', {
      ok: get.ok,
      keys: keys(get.data),
      journalCount: obj(get.data['journal'])['count'] ?? null,
      attachmentCount: obj(get.data['attachments'])['count'] ?? null,
    });
  }

  const psearch = await call('problem_search', { limit: 3, active: true });
  const prows = list(psearch.data['records']);
  out('problem_search', {
    count: psearch.data['count'],
    recordKeys: prows[0] ? keys(prows[0]) : [],
  });
  const any = await call('problem_search', { active: false, limit: 1 });
  const pnum = plain(list(any.data['records'])[0]?.['number']) || plain(prows[0]?.['number']);
  if (pnum !== '') {
    const pget = await call('problem_get', { id: pnum });
    out('problem_get', {
      ok: pget.ok,
      linkedIncidents: obj(pget.data['linkedIncidents'])['count'] ?? null,
      linkedTotal: obj(pget.data['linkedIncidents'])['total'] ?? null,
      journalCount: obj(pget.data['journal'])['count'] ?? null,
    });
  }
  return {};
}

async function writeChecks(sn: SnClient): Promise<void> {
  const created: Array<{ table: string; sysId: string }> = [];
  try {
    const close = await call('choice_list', { table: 'incident', field: 'close_code' });
    const closeCode = String(list(close.data['choices'])[0]?.['label'] ?? '');
    out('close_code choices', { count: close.data['count'] });

    const inc = await call('incident_create', {
      shortDescription: `${MARK} M12 incident`,
      description: 'Created by the M12 PDI check; deleted afterwards.',
      impact: 3,
      urgency: 3,
    });
    const incRec = obj(inc.data['record']);
    const incId = plain(incRec['sys_id']);
    const incNumber = plain(incRec['number']);
    out('incident_create', { ok: inc.ok, number: incNumber, keys: keys(incRec) });
    if (incId === '') return;
    created.push({ table: 'incident', sysId: incId });

    const c = await call('incident_add_note', {
      id: incNumber,
      text: `${MARK} comment`,
      kind: 'comment',
    });
    const w = await call('incident_add_note', {
      id: incNumber,
      text: `${MARK} note`,
      kind: 'work_note',
    });
    out('incident_add_note', { comment: c.ok, workNote: w.ok });

    const upd = await call('incident_update', { id: incNumber, state: 'In Progress' });
    out('incident_update state label', { ok: upd.ok, code: upd.code ?? null });

    const got = await call('incident_get', { id: incNumber });
    const journal = obj(got.data['journal']);
    out('incident_get after notes', {
      journalCount: journal['count'],
      types: [...new Set(list(journal['entries']).map((e) => e['type']))].sort(),
    });

    const prb = await call('problem_create', {
      shortDescription: `${MARK} M12 problem`,
      impact: 3,
      urgency: 3,
    });
    const prbRec = obj(prb.data['record']);
    const prbId = plain(prbRec['sys_id']);
    const prbNumber = plain(prbRec['number']);
    out('problem_create', { ok: prb.ok, number: prbNumber });
    if (prbId === '') return;
    created.push({ table: 'problem', sysId: prbId });

    const link = await call('problem_link_incident', {
      problemId: prbNumber,
      incidentIds: [incNumber],
    });
    out('problem_link_incident', { linked: link.data['linked'], failed: link.data['failed'] });
    const pupd = await call('problem_update', { id: prbNumber, workNote: `${MARK} problem note` });
    out('problem_update workNote', { ok: pupd.ok });
    const pget = await call('problem_get', { id: prbNumber });
    out('problem_get after link', {
      linked: obj(pget.data['linkedIncidents'])['count'],
      journalCount: obj(pget.data['journal'])['count'],
    });

    const res = await call('incident_resolve', {
      id: incNumber,
      closeCode,
      closeNotes: `${MARK} resolved`,
    });
    out('incident_resolve', { ok: res.ok, code: res.code ?? null });
    const after = await call('incident_get', { id: incNumber, includeJournal: false });
    out('incident state after resolve', {
      state: obj(obj(after.data['record'])['state']),
    });
  } finally {
    for (const item of created.reverse()) {
      try {
        const res = await sn.request('DELETE', tableRecordUrl(sn.origin, item.table, item.sysId), {
          kind: 'record',
        });
        out(`cleanup delete ${item.table}`, { status: res.status });
      } catch (error) {
        out(`cleanup delete ${item.table} FAILED`, {
          message: error instanceof Error ? error.message : 'unknown',
        });
      }
    }
    for (const table of ['incident', 'problem']) {
      const left = await listRecords(sn, table, {
        query: `short_descriptionLIKE${MARK}`,
        fields: ['number'],
        limit: 10,
      });
      out(`leftover ${MARK} ${table} records`, { count: left.records.length });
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
    { name: 'pdi-itsm', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', { incidentProblem: names.filter((n) => /^(incident|problem)_/.test(n)).length });
  try {
    await readChecks(sn);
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
    process.stderr.write(`pdi-itsm stopped: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
