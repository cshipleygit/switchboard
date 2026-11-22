/**
 * PDI check for M17 (SPEC §8.11, §8.13): the developer artifact and property tools, called
 * through the real `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:dev            # reads only
 *   npm run build && npm run pdi:dev -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names, lengths and
 * error codes, no record values.
 *
 * Reads: list and get one record of each artifact type, `script_search`, `property_get` (and a
 * password-type property, which must come back redacted). With `--writes`: uses (or creates) a
 * `[switchboard-verify]` update set, makes it current, creates and updates a `[switchboard-verify]`
 * script include and confirms each landed in that set, sets a custom test property (create, then
 * change), reads it back, then deletes the script include and the property. The update set is
 * left as found (a completed leftover is re-opened and completed again; deleting update sets
 * needs update_set_admin, which the API user lacks, so none is deleted). The run stops after the
 * first authentication failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M17';
const WRITES = process.argv.includes('--writes');
const TYPES = [
  'script_include',
  'business_rule',
  'client_script',
  'ui_action',
  'ui_policy',
  'ui_script',
  'ui_page',
  'scheduled_job',
  'fix_script',
  'acl',
  'scripted_rest_api',
  'scripted_rest_resource',
  'widget',
] as const;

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
    const error = (data['error'] ?? data) as Record<string, unknown>;
    const code = typeof error['code'] === 'string' ? error['code'] : 'PROTOCOL_ERROR';
    out(`${name} ERROR`, { code, httpStatus: error['httpStatus'] ?? null });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data: error, code };
  }
  return { ok: true, data };
}

/** Calls a tool that asks for confirmation, then repeats it with the token (the check is the user). */
async function confirmed(name: string, args: Record<string, unknown>): Promise<Outcome> {
  const first = await call(name, args);
  if (first.data['status'] !== 'confirmation_required') return first;
  return call(name, { ...args, confirmToken: first.data['confirmToken'] });
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
/** Value of a field in a displayValue=both record. */
const raw = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v)['value']));

async function readChecks(): Promise<void> {
  const nameOf: Record<string, string> = { ui_policy: 'short_description' };
  for (const type of TYPES) {
    const l = await call('dev_artifact_list', { type, limit: 2 });
    const rows = list(l.data['records']);
    out(`list ${type}`, {
      ok: l.ok,
      count: l.data['count'] ?? null,
      firstKeys: Object.keys(obj(rows[0])),
    });
    const first = rows[0];
    if (first === undefined) continue;
    const g = await call('dev_artifact_get', { type, id: raw(first['sys_id']) });
    const record = obj(g.data['record']);
    out(`get ${type}`, {
      ok: g.ok,
      scriptFields: g.data['scriptFields'] ?? null,
      scriptLengths: Object.fromEntries(
        ((g.data['scriptFields'] as string[] | undefined) ?? []).map((f) => [
          f,
          str(record[f]).length,
        ]),
      ),
      truncatedFields: g.data['truncatedFields'] ?? null,
      hasName: raw(record[nameOf[type] ?? 'name']) !== '',
    });
  }
  const filtered = await call('dev_artifact_list', {
    type: 'script_include',
    scope: 'global',
    active: true,
    text: 'Util',
    limit: 3,
  });
  out('list script_include text+scope+active', { ok: filtered.ok, count: filtered.data['count'] });

  const search = await call('script_search', { text: 'GlideRecord' });
  out('script_search GlideRecord', {
    ok: search.ok,
    count: search.data['count'],
    truncated: search.data['truncated'] ?? false,
    types: [...new Set(list(search.data['hits']).map((h) => str(h['type'])))],
    skipped: search.data['skipped'] ?? null,
    firstMatchKeys: Object.keys(obj(list(obj(list(search.data['hits'])[0])['matches'])[0])),
  });
  const narrow = await call('script_search', { text: 'GlideRecord', types: ['fix_script'] });
  out('script_search fix_script only', { ok: narrow.ok, count: narrow.data['count'] });

  const prefix = await call('property_get', { prefix: 'glide.ui.' });
  out('property_get prefix glide.ui.', {
    ok: prefix.ok,
    count: prefix.data['count'],
    keys: Object.keys(obj(list(prefix.data['records'])[0])),
  });
  const names = list(prefix.data['records'])
    .slice(0, 2)
    .map((r) => raw(r['name']));
  if (names.length > 0) {
    const byName = await call('property_get', { names: [...names, 'x_no_such.property'] });
    out('property_get names', {
      ok: byName.ok,
      count: byName.data['count'],
      notFound: byName.data['notFound'] ?? null,
    });
  }
  // A password-type property must come back redacted.
  const secret = await call('table_query', {
    table: 'sys_properties',
    query: 'type=password2^ORtype=password',
    fields: ['name'],
    limit: 1,
  });
  const secretName = raw(list(secret.data['records'])[0]?.['name']);
  if (secretName !== '') {
    const r = await call('property_get', { names: [secretName] });
    const rec = list(r.data['records'])[0];
    out('property_get password-type', { value: raw(rec?.['value']) });
  } else {
    out('property_get password-type', 'none on the instance');
  }
  const bad = await call('property_get', {});
  out('property_get no names/prefix', { code: bad.code ?? 'OK?' });
}

const created: {
  set?: string;
  setWasComplete?: boolean;
  setIsNew?: boolean;
  script?: string;
  property?: string;
  noPrefsBefore?: boolean;
} = {};

async function writeChecks(): Promise<void> {
  const stamp = new Date()
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14);
  const before = await call('update_set_current_get');
  created.noPrefsBefore =
    before.data['updateSet'] === null && list(before.data['byScope']).length === 0;
  out('before: current set', {
    hasCurrent: before.data['updateSet'] !== null,
    reason: before.data['reason'] ?? null,
  });

  const scriptName = `SwitchboardVerifyM17_${stamp}`;
  const propName = `x_switchboard_verify.m17_${stamp}`;
  if (created.noPrefsBefore) {
    const refused = await call('dev_artifact_create', {
      type: 'script_include',
      fields: { name: scriptName, script: `// ${MARK}`, active: false },
    });
    out('dev_artifact_create on the Default set', { code: refused.code ?? 'NOT REFUSED' });
    if (refused.ok) created.script = str(refused.data['sysId']);
  }

  // Reuse a leftover test update set rather than creating more (they cannot be deleted by the API user).
  const found = await call('table_query', {
    table: 'sys_update_set',
    query: `nameSTARTSWITH[switchboard-verify]^application=global^ORDERBYDESCsys_created_on`,
    fields: ['sys_id', 'state'],
    limit: 5,
  });
  const leftovers = list(found.data['records']);
  const usable = leftovers.find((r) => ['in progress', 'complete'].includes(raw(r['state'])));
  if (usable !== undefined) {
    created.set = raw(usable['sys_id']);
    created.setWasComplete = raw(usable['state']) === 'complete';
    if (created.setWasComplete) {
      const reopen = await call('table_update', {
        table: 'sys_update_set',
        sysId: created.set,
        fields: { state: 'in progress' },
      });
      out('reopen leftover update set', { ok: reopen.ok, code: reopen.code ?? null });
      if (!reopen.ok) return;
    }
    out('update set', { reused: true, wasComplete: created.setWasComplete });
  } else {
    const create = await call('update_set_create', {
      name: `${MARK} ${stamp}`,
      description: `${MARK} created by scripts/pdi-dev.ts; safe to delete`,
    });
    created.set = str(obj(create.data['updateSet'])['sysId']);
    created.setIsNew = true;
    out('update set', { reused: false, ok: create.ok });
  }
  if (created.set === undefined || created.set === '') return;
  const setCurrent = await call('update_set_set_current', { id: created.set });
  out('update_set_set_current', { ok: setCurrent.ok });

  const landed = (o: Outcome): unknown => ({
    ok: o.ok,
    code: o.code ?? null,
    landedInTestSet: str(obj(o.data['updateSet'])['sysId']) === created.set,
    updateSetCheck: o.data['updateSetCheck'] ?? null,
    action: o.data['action'] ?? null,
  });

  const create = await confirmed('dev_artifact_create', {
    type: 'script_include',
    fields: {
      name: scriptName,
      api_name: scriptName,
      script: `// ${MARK}\nvar ${scriptName} = Class.create();\n${scriptName}.prototype = { initialize: function () {}, type: '${scriptName}' };`,
      description: `${MARK} PDI check, safe to delete`,
      active: false,
    },
  });
  created.script = str(create.data['sysId']);
  out('dev_artifact_create script_include', landed(create));
  if (created.script === '') return;

  const update = await confirmed('dev_artifact_update', {
    type: 'script_include',
    id: scriptName,
    fields: { description: `${MARK} PDI check (updated)` },
  });
  out('dev_artifact_update (by name)', {
    ...(landed(update) as Record<string, unknown>),
    fieldsChanged: update.data['fieldsChanged'] ?? null,
  });

  const get = await call('dev_artifact_get', { type: 'script_include', id: scriptName });
  out('dev_artifact_get created', {
    ok: get.ok,
    scriptContainsMarker: str(obj(get.data['record'])['script']).includes(MARK),
  });
  const search = await call('script_search', { text: scriptName, types: ['script_include'] });
  out('script_search finds it', { count: search.data['count'] });
  const listed = await call('dev_artifact_list', { type: 'script_include', text: scriptName });
  out('dev_artifact_list finds it', { count: listed.data['count'] });

  // property_set: always confirmed; create then change.
  const first = await call('property_set', {
    name: propName,
    value: 'one',
    description: `${MARK} test property, safe to delete`,
  });
  out('property_set asks for confirmation', { status: first.data['status'] ?? null });
  const set1 = await call('property_set', {
    name: propName,
    value: 'one',
    description: `${MARK} test property, safe to delete`,
    confirmToken: first.data['confirmToken'],
  });
  created.property = str(set1.data['sysId']);
  out('property_set create', {
    ...(landed(set1) as Record<string, unknown>),
    created: set1.data['created'] ?? null,
  });
  const set2 = await confirmed('property_set', { name: propName, value: 'two' });
  out('property_set change', {
    ...(landed(set2) as Record<string, unknown>),
    created: set2.data['created'] ?? null,
  });
  const read = await call('property_get', { names: [propName] });
  out('property_get reads it back', {
    value: raw(list(read.data['records'])[0]?.['value']),
    type: raw(list(read.data['records'])[0]?.['type']),
  });
  const pw = await confirmed('property_set', { name: propName, value: 'x', type: 'password2' });
  out('property_set password type', { code: pw.code ?? 'NOT REFUSED' });
}

async function cleanup(): Promise<void> {
  if (!WRITES) return;
  if (created.property !== undefined && created.property !== '') {
    const d = await confirmed('table_delete', { table: 'sys_properties', sysId: created.property });
    out('cleanup property', { ok: d.ok, code: d.code ?? null });
  }
  if (created.script !== undefined && created.script !== '') {
    const d = await confirmed('table_delete', {
      table: 'sys_script_include',
      sysId: created.script,
    });
    out('cleanup script include', { ok: d.ok, code: d.code ?? null });
  }
  if (created.set !== undefined && created.set !== '') {
    const c = await call('update_set_complete', { id: created.set });
    out('complete test update set', { ok: c.ok, state: c.data['state'] ?? null });
    const xml = await call('table_query', {
      table: 'sys_update_xml',
      query: `update_set=${created.set}`,
      fields: ['sys_id'],
      limit: 50,
    });
    out('update set kept (deleting needs update_set_admin)', {
      new: created.setIsNew ?? false,
      sysUpdateXmlRows: xml.data['count'],
    });
  }
  if (created.noPrefsBefore === true) {
    const prefs = await call('table_query', {
      table: 'sys_user_preference',
      query: 'user=javascript:gs.getUserID()^name=sys_update_set^ORnameSTARTSWITHupdateSetForScope',
      fields: ['sys_id'],
      limit: 20,
    });
    for (const p of list(prefs.data['records'])) {
      await confirmed('table_delete', { table: 'sys_user_preference', sysId: raw(p['sys_id']) });
    }
    out('cleanup preference rows', list(prefs.data['records']).length);
  }
  const props = await call('table_query', {
    table: 'sys_properties',
    query: 'nameSTARTSWITHx_switchboard_verify.m17_',
    fields: ['sys_id'],
    limit: 5,
  });
  const scripts = await call('table_query', {
    table: 'sys_script_include',
    query: 'nameSTARTSWITHSwitchboardVerifyM17',
    fields: ['sys_id'],
    limit: 5,
  });
  out('leftovers', { properties: props.data['count'], scriptIncludes: scripts.data['count'] });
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
    { name: 'pdi-dev', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', {
    dev: names.filter(
      (n) => n.startsWith('dev_artifact_') || n === 'script_search' || n.startsWith('property_'),
    ).length,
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
          if (rec['level'] === 'warn' || rec['level'] === 'error')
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
    process.stderr.write(`pdi-dev stopped: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
