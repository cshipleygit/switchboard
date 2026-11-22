/**
 * PDI check for M19 (SPEC §8.9): the nine CMDB tools, called through the real `dist/bin.js serve`
 * over stdio.
 *
 *   npm run build && npm run pdi:cmdb            # reads only
 *   npm run build && npm run pdi:cmdb -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names and error
 * codes, no record values. With `--writes` it upserts two `[switchboard-verify]`
 * `cmdb_ci_linux_server` CIs (one through the other's `relations`), reads them, updates one,
 * upserts again (no duplicate), adds and deletes relations, then deletes both CIs through
 * `table_delete` (confirmation, then the token) and counts what is left. The run stops after the
 * first authentication failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify]';
const CLASS = 'cmdb_ci_linux_server';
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
  const classes = await call('cmdb_class_list', { text: 'linux' });
  out('cmdb_class_list', { count: classes.data['count'], capped: classes.data['capped'] ?? false });
  const sub = await call('cmdb_class_list', { baseClass: 'cmdb_ci_server', depth: 1 });
  out('cmdb_class_list cmdb_ci_server', { count: sub.data['count'] });
  const missing = await call('cmdb_class_list', { baseClass: 'cmdb_ci_no_such_class' });
  out('cmdb_class_list unknown base', { code: missing.code ?? null });

  const describe = await call('cmdb_class_describe', { className: CLASS });
  out('cmdb_class_describe', {
    keys: keys(describe.data),
    attributeCount: describe.data['attributeCount'],
    relationshipRuleCount: describe.data['relationshipRuleCount'],
  });

  const search = await call('cmdb_ci_search', { className: 'cmdb_ci_server', limit: 3 });
  const rows = list(search.data['records']);
  out('cmdb_ci_search', {
    count: search.data['count'],
    total: search.data['total'] ?? null,
    nextOffset: search.data['nextOffset'] ?? null,
    recordKeys: keys(rows[0]),
  });
  const id = str(rows[0]?.['sys_id']);
  if (id === '') return;
  const get = await call('cmdb_ci_get', { className: 'cmdb_ci_server', sysId: id });
  out('cmdb_ci_get', {
    ok: get.ok,
    attributeCount: keys(get.data['attributes']).length,
    inbound: list(get.data['inbound']).length,
    outbound: list(get.data['outbound']).length,
  });
  const graph = await call('cmdb_ci_relations', { sysId: id, depth: 2 });
  out('cmdb_ci_relations', {
    nodes: graph.data['nodeCount'],
    edges: graph.data['edgeCount'],
    truncated: graph.data['truncated'] ?? false,
  });
}

const created: string[] = [];

async function writeChecks(): Promise<void> {
  const a = `${MARK} cmdb a`;
  const b = `${MARK} cmdb b`;
  const up = await call('cmdb_ci_upsert', {
    className: CLASS,
    values: { name: a, short_description: 'M19 PDI check; deleted afterwards.' },
    relations: [
      { className: CLASS, values: { name: b }, type: 'Runs on::Runs', direction: 'outbound' },
    ],
  });
  const aId = str(up.data['sysId']);
  const bId = str(list(up.data['related'])[0]?.['sysId']);
  out('cmdb_ci_upsert', {
    ok: up.ok,
    operation: up.data['operation'],
    related: list(up.data['related']).map((r) => r['operation']),
    relations: list(up.data['relations']).map((r) => r['operation']),
    hasIds: aId !== '' && bId !== '',
  });
  if (aId !== '') created.push(aId);
  if (bId !== '') created.push(bId);
  if (aId === '') return;

  const again = await call('cmdb_ci_upsert', { className: CLASS, values: { name: a } });
  out('cmdb_ci_upsert again', {
    operation: again.data['operation'],
    sameSysId: again.data['sysId'] === aId,
  });

  const get = await call('cmdb_ci_get', { className: CLASS, sysId: aId });
  const outbound = list(get.data['outbound']);
  out('cmdb_ci_get after upsert', { outbound: outbound.length, keys: keys(outbound[0]) });
  const relId = str(outbound[0]?.['relSysId']);

  const upd = await call('cmdb_ci_update', {
    className: CLASS,
    sysId: aId,
    attributes: { short_description: 'M19 PDI check, updated' },
  });
  out('cmdb_ci_update', { ok: upd.ok, recordKeys: keys(upd.data['record']) });

  const graph = await call('cmdb_ci_relations', { sysId: aId, direction: 'down' });
  out('cmdb_ci_relations new CI', {
    nodes: graph.data['nodeCount'],
    edges: graph.data['edgeCount'],
  });

  if (bId !== '') {
    const add = await call('cmdb_relation_add', {
      className: CLASS,
      sysId: bId,
      outbound: [{ target: aId, type: 'Depends on::Used by' }],
    });
    out('cmdb_relation_add', {
      ok: add.ok,
      code: add.code ?? null,
      outbound: list(add.data['outbound']).length,
    });
    const g2 = await call('cmdb_ci_get', { className: CLASS, sysId: bId });
    for (const rel of list(g2.data['outbound'])) {
      const r = await confirmed('cmdb_relation_delete', {
        className: CLASS,
        sysId: bId,
        relSysId: str(rel['relSysId']),
      });
      out('cmdb_relation_delete (b)', { ok: r.ok });
    }
  }
  if (relId !== '') {
    const del = await confirmed('cmdb_relation_delete', {
      className: CLASS,
      sysId: aId,
      relSysId: relId,
    });
    out('cmdb_relation_delete', { ok: del.ok, deleted: del.data['deleted'] ?? null });
  }
}

async function cleanup(): Promise<void> {
  if (!WRITES) return;
  // Anything the run created, plus anything a failed run left under the test prefix.
  const found = await call('cmdb_ci_search', {
    className: 'cmdb_ci',
    query: `nameSTARTSWITH${MARK}`,
    limit: 50,
  });
  const ids = new Set([...created, ...list(found.data['records']).map((r) => str(r['sys_id']))]);
  for (const sysId of ids) {
    if (sysId === '') continue;
    const r = await confirmed('table_delete', { table: CLASS, sysId });
    out('cleanup table_delete', { ok: r.ok, code: r.code ?? null });
  }
  const left = await call('cmdb_ci_search', {
    className: 'cmdb_ci',
    query: `nameSTARTSWITH${MARK}`,
  });
  const rels = await call('table_query', {
    table: 'cmdb_rel_ci',
    query: `parent.nameSTARTSWITH${MARK}^ORchild.nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
  });
  out(`leftover ${MARK}`, { cis: left.data['count'], relations: rels.data['count'] });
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
    args: ['dist/bin.js', 'serve', '--profile', 'cmdb', '--log-level', 'info'],
    env: {
      ...(process.env as Record<string, string>),
      SN_ENVIRONMENT: 'development',
      SWITCHBOARD_TIERS: WRITES ? 'cmdb_write' : '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-cmdb', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', { cmdb: names.filter((n) => n.startsWith('cmdb_')).length });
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
    process.stderr.write(`pdi-cmdb stopped: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
