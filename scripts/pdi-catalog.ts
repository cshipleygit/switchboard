/**
 * PDI check for M14 (SPEC §8.6, §8.7): the seven catalog/request/approval tools and the five
 * knowledge tools, called through the real `dist/bin.js serve` over stdio, then a clean-up
 * through switchboard's own client.
 *
 *   npm run build && npm run pdi:catalog            # reads only
 *   npm run build && npm run pdi:catalog -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names and error
 * codes, no record values. With `--writes` it orders one demo catalog item, reads the requested
 * item and its variables, decides its approval (if one exists), creates and updates one draft
 * article, and deletes everything it made (the deletes are clean-up through the client, not
 * tools). It touches no change tables. The run stops after the first authentication failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { listRecords } from '../src/sn/paging.js';
import { tableRecordUrl, tableUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify]';
const WRITES = process.argv.includes('--writes');
const DEMO_ITEM = 'Standard Laptop';
const DEMO_VARIABLE = 'Additional_software_requirements';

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
/** `both` display mode returns {value, display}; this takes the plain value either way. */
const plain = (v: unknown): string => {
  const o = obj(v);
  const raw = 'value' in o ? o['value'] : v;
  return typeof raw === 'string' ? raw : '';
};

async function readChecks(): Promise<void> {
  const search = await call('catalog_search', { text: 'laptop', limit: 3 });
  const items = list(search.data['records']);
  out('catalog_search', {
    ok: search.ok,
    count: search.data['count'],
    total: search.data['total'] ?? null,
    recordKeys: items[0] ? keys(items[0]) : [],
  });
  const none = await call('catalog_search', { text: 'zzzznothingzzzz' });
  out('catalog_search no match', { ok: none.ok, count: none.data['count'] });
  const first = typeof items[0]?.['sysId'] === 'string' ? (items[0]['sysId'] as string) : '';
  if (first !== '') {
    const get = await call('catalog_item_get', { itemId: first });
    const item = obj(get.data['item']);
    const firstVar = list(item['variables'])[0];
    out('catalog_item_get', {
      ok: get.ok,
      keys: keys(item),
      variableCount: item['variableCount'],
      variableKeys: firstVar ? keys(firstVar) : [],
    });
  }

  const req = await call('request_search', { limit: 3 });
  const reqRows = list(req.data['records']);
  out('request_search', {
    ok: req.ok,
    count: req.data['count'],
    recordKeys: reqRows[0] ? keys(reqRows[0]) : [],
  });
  const byState = await call('request_search', { state: 'Open', limit: 1 });
  out('request_search state label', { ok: byState.ok, code: byState.code ?? null });
  const forMe = await call('request_search', { requestedForMe: true, limit: 1 });
  out('request_search requestedForMe', { ok: forMe.ok, count: forMe.data['count'] ?? null });
  const number = plain(reqRows[0]?.['number']);
  if (number !== '') {
    const get = await call('request_item_get', { id: number });
    const variables = obj(get.data['variables']);
    out('request_item_get', {
      ok: get.ok,
      recordKeys: keys(obj(get.data['record'])),
      variableCount: variables['count'] ?? null,
    });
  }

  const mine = await call('approval_list', { limit: 3 });
  out('approval_list mine', { ok: mine.ok, count: mine.data['count'] ?? null });
  const all = await call('approval_list', { mine: false, state: 'Approved', limit: 3 });
  const approvals = list(all.data['records']);
  out('approval_list all approved', {
    ok: all.ok,
    count: all.data['count'] ?? null,
    recordKeys: approvals[0] ? keys(approvals[0]) : [],
  });
  const forTable = await call('approval_list', {
    mine: false,
    sourceTable: 'sc_req_item',
    limit: 1,
  });
  out('approval_list sourceTable', { ok: forTable.ok, count: forTable.data['count'] ?? null });
  const decided = plain(approvals[0]?.['sys_id']);
  if (decided !== '' && WRITES) {
    const refuse = await call('approval_decide', { approvalId: decided, decision: 'approved' });
    out('approval_decide on a decided approval', { code: refuse.code ?? null });
  }

  const bases = await call('kb_list_bases', { limit: 5 });
  const baseRows = list(bases.data['records']);
  out('kb_list_bases', {
    ok: bases.ok,
    count: bases.data['count'],
    recordKeys: baseRows[0] ? keys(baseRows[0]) : [],
  });
  const withText = await call('kb_list_bases', { text: 'IT', limit: 5 });
  out('kb_list_bases text', { count: withText.data['count'] ?? null });
  const kb = await call('kb_search', { text: 'password', limit: 3 });
  const found = list(kb.data['records']);
  out('kb_search', {
    ok: kb.ok,
    source: kb.data['source'],
    fallback: obj(kb.data['fallback'])['reason'] ?? null,
    count: kb.data['count'],
    recordKeys: found[0] ? keys(found[0]) : [],
  });
  const inBase = await call('kb_search', {
    text: 'password',
    kbId: 'IT',
    language: 'en',
    limit: 3,
  });
  out('kb_search kbId + language', {
    ok: inBase.ok,
    count: inBase.data['count'] ?? null,
    code: inBase.code ?? null,
  });
  const article = plain(found[0]?.['number']);
  if (article !== '') {
    const get = await call('kb_article_get', { id: article });
    const a = obj(get.data['article']);
    out('kb_article_get', {
      ok: get.ok,
      source: get.data['source'],
      keys: keys(a),
      textChars: typeof a['text'] === 'string' ? a['text'].length : null,
      textTruncated: a['textTruncated'] ?? false,
    });
  }
}

interface Made {
  readonly table: string;
  readonly sysId: string;
}

/** Deepest first: tasks and approvals, the RITM, then the request, option rows and the article. */
const DELETE_ORDER = [
  'sc_task',
  'sysapproval_approver',
  'sc_req_item',
  'sc_request',
  'sc_item_option',
  'kb_knowledge',
];

async function writeChecks(sn: SnClient): Promise<void> {
  const made: Made[] = [];
  let ritmId = '';
  try {
    const found = await call('catalog_search', { text: DEMO_ITEM, limit: 10 });
    const item = list(found.data['records']).find((r) => r['name'] === DEMO_ITEM);
    const itemId = typeof item?.['sysId'] === 'string' ? (item['sysId'] as string) : '';
    out('demo item found', { found: itemId !== '' });
    if (itemId !== '') {
      const order = await call('catalog_order', {
        itemId,
        variables: { [DEMO_VARIABLE]: `${MARK} M14 variable value` },
        quantity: 1,
      });
      const request = obj(order.data['request']);
      out('catalog_order', { ok: order.ok, code: order.code ?? null, requestKeys: keys(request) });
      const requestId = plain(request['sys_id']) || plain(request['request_id']);
      const reqNumber = plain(request['number']) || plain(request['request_number']);
      if (requestId !== '') {
        made.push({ table: 'sc_request', sysId: requestId });
        await sn.request('PATCH', tableRecordUrl(sn.origin, 'sc_request', requestId), {
          kind: 'record',
          body: { json: { special_instructions: `${MARK} M14 test request` } },
        });
      }
      if (reqNumber !== '') {
        const rs = await call('request_search', { text: reqNumber });
        const rows = list(rs.data['records']);
        out('request_search by request number', { count: rs.data['count'] });
        ritmId = plain(rows[0]?.['sys_id']);
        const ritmNumber = plain(rows[0]?.['number']);
        if (ritmId !== '') {
          const get = await call('request_item_get', { id: ritmNumber });
          const vars = list(obj(get.data['variables'])['items']);
          out('request_item_get after order', {
            ok: get.ok,
            variableCount: vars.length,
            names: vars.map((v) => v['name']),
            valueMatches: vars.some((v) => String(v['value']).startsWith(MARK)),
          });
          // The demo item needs no approval, so give the test RITM one for the connected user.
          const me = await listRecords(sn, 'sys_user', {
            query: 'sys_id=javascript:gs.getUserID()',
            fields: ['sys_id'],
            limit: 1,
          });
          const meId = plain(me.records[0]?.['sys_id']);
          if (meId !== '') {
            const created = await sn.request('POST', tableUrl(sn.origin, 'sysapproval_approver'), {
              kind: 'collection',
              body: { json: { sysapproval: ritmId, approver: meId, state: 'requested' } },
            });
            out('test approval created', { status: created.status });
          }
          const approvals = await call('approval_list', {
            mine: true,
            // (source_table is not filled for a row made through the API)
            limit: 50,
          });
          const forRitm = list(approvals.data['records']).filter(
            (a) => plain(a['sysapproval']) === ritmId || plain(a['document_id']) === ritmId,
          );
          out('approval rows for the test RITM', { count: forRitm.length });
          const approvalId = plain(forRitm[0]?.['sys_id']);
          if (approvalId !== '') {
            const decide = await call('approval_decide', {
              approvalId,
              decision: 'approved',
              comments: `${MARK} approved by the M14 check`,
            });
            out('approval_decide', {
              ok: decide.ok,
              code: decide.code ?? null,
              state: obj(decide.data['record'])['state'],
            });
            const again = await call('approval_decide', { approvalId, decision: 'rejected' });
            out('approval_decide twice', { code: again.code ?? null });
          }
        }
      }
    }

    const bases = await call('kb_list_bases', { text: 'IT', limit: 5 });
    const kb = list(bases.data['records']).find((r) => r['title'] === 'IT');
    const kbTitle = typeof kb?.['title'] === 'string' ? kb['title'] : '';
    if (kbTitle !== '') {
      const create = await call('kb_article_create', {
        kbId: kbTitle,
        shortDescription: `${MARK} M14 article`,
        text: '<p>Created by the M14 PDI check.</p>',
      });
      const rec = obj(create.data['record']);
      out('kb_article_create', {
        ok: create.ok,
        code: create.code ?? null,
        state: rec['workflow_state'],
        keys: keys(rec),
      });
      const articleId = plain(rec['sys_id']);
      const articleNumber = plain(rec['number']);
      if (articleId !== '') {
        made.push({ table: 'kb_knowledge', sysId: articleId });
        const upd = await call('kb_article_update', {
          id: articleNumber || articleId,
          fields: { short_description: `${MARK} M14 article (updated)`, text: '<p>Updated.</p>' },
        });
        out('kb_article_update', { ok: upd.ok, code: upd.code ?? null });
        const get = await call('kb_article_get', { id: articleNumber || articleId });
        const a = obj(get.data['article']);
        out('kb_article_get draft', {
          ok: get.ok,
          source: get.data['source'],
          textMatches: a['text'] === '<p>Updated.</p>',
          state: a['workflow_state'],
        });
      }
    }
  } finally {
    if (ritmId !== '') {
      const options = await listRecords(sn, 'sc_item_option_mtom', {
        query: `request_item=${ritmId}`,
        fields: ['sc_item_option'],
        limit: 100,
      });
      for (const r of options.records) {
        const id = plain(r['sc_item_option']);
        if (id !== '') made.push({ table: 'sc_item_option', sysId: id });
      }
      for (const [table, field] of [
        ['sysapproval_approver', 'sysapproval'],
        ['sc_task', 'request_item'],
      ] as const) {
        const rows = await listRecords(sn, table, {
          query: `${field}=${ritmId}`,
          fields: ['sys_id'],
          limit: 50,
        });
        for (const r of rows.records) made.push({ table, sysId: plain(r['sys_id']) });
      }
      made.push({ table: 'sc_req_item', sysId: ritmId });
    }
    made.sort((a, b) => DELETE_ORDER.indexOf(a.table) - DELETE_ORDER.indexOf(b.table));
    for (const item of made) {
      if (item.sysId === '') continue;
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
    for (const [table, query] of [
      ['sc_request', `special_instructionsLIKE${MARK}`],
      ['sc_req_item', `request.special_instructionsLIKE${MARK}`],
      ['kb_knowledge', `short_descriptionLIKE${MARK}`],
    ] as const) {
      const left = await listRecords(sn, table, { query, fields: ['sys_id'], limit: 10 });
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
    { name: 'pdi-catalog', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', {
    catalogKnowledge: names.filter((n) => /^(catalog|request|approval|kb)_/.test(n)).length,
  });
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
      `pdi-catalog stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
