/**
 * PDI check for M16 (SPEC §8.10, §8.13): the update-set tools and the update-set discipline of
 * metadata writes, called through the real `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:updateset            # reads only
 *   npm run build && npm run pdi:updateset -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names, states and
 * error codes, no record values.
 *
 * With `--writes`: notes the API identity's current update set, tries a metadata write while
 * none is chosen (must be refused), creates a `[switchboard-verify]` update set, makes it
 * current, creates, updates and deletes a `[switchboard-verify]` script include (each must land
 * in that set), completes the set, previews a non-existent remote set (error mapping only), then
 * cleans up: the update set (its sys_update_xml rows go with it; deleting it needs the
 * update_set_admin role, so without that role it stays and is reported) and the preference rows
 * this run created. The deleted script
 * include's sys_update_version rows stay (the platform refuses to delete them); they are counted.
 * `--cleanup-only` removes test update sets an earlier run left behind. The run stops after the first authentication
 * failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify]';
const WRITES = process.argv.includes('--writes');
/** Only clean up what an earlier `--writes` run left behind. */
const CLEANUP_ONLY = process.argv.includes('--cleanup-only');
const NO_SUCH_ID = '0123456789abcdef0123456789abcdef';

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
const keys = (o: unknown): string[] => Object.keys(obj(o)).sort();
/** Value of a field in a displayValue=both record. */
const raw = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v)['value']));

async function readChecks(): Promise<void> {
  const sets = await call('update_set_list', { limit: 3 });
  const rows = list(sets.data['records']);
  out('update_set_list', {
    count: sets.data['count'],
    total: sets.data['total'] ?? null,
    recordKeys: keys(rows[0]),
  });
  const done = await call('update_set_list', {
    state: 'complete',
    application: 'global',
    limit: 1,
  });
  out('update_set_list complete+global', { count: done.data['count'], total: done.data['total'] });
  const id = raw(rows[0]?.['sys_id']);
  if (id !== '') {
    const get = await call('update_set_get', { id });
    out('update_set_get', {
      keys: keys(get.data),
      updateSetKeys: keys(get.data['updateSet']),
      changeCount: get.data['changeCount'],
      types: Object.keys(obj(get.data['countsByType'])).length,
      changes: list(get.data['changes']).length,
    });
  }
  const current = await call('update_set_current_get');
  out('update_set_current_get', {
    hasCurrent: current.data['updateSet'] !== null,
    reason: current.data['reason'] ?? null,
    effectiveIsDefault: obj(current.data['effective'])['isDefault'] ?? null,
    byScope: list(current.data['byScope']).length,
    metadataWritesAllowed: current.data['metadataWritesAllowed'],
  });
  const progress = await call('cicd_progress_get', { progressId: NO_SUCH_ID });
  out('cicd_progress_get unknown id', { code: progress.code ?? null });
}

const created: {
  set?: string;
  script?: string;
  scriptName?: string;
  /** The script include's sys_id, kept after it is deleted (for its version rows). */
  scriptId?: string;
  /** The API identity had no update-set preference rows before the run. */
  noPrefsBefore?: boolean;
} = {};

async function writeChecks(): Promise<void> {
  const stamp = new Date()
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14);
  const before = await call('update_set_current_get');
  out('before: current set', {
    hasCurrent: before.data['updateSet'] !== null,
    reason: before.data['reason'] ?? null,
  });
  created.noPrefsBefore =
    before.data['updateSet'] === null && list(before.data['byScope']).length === 0;

  // A metadata write with no (non-Default) current set must be refused before anything is sent.
  const scriptName = `SwitchboardVerifyM16_${stamp}`;
  created.scriptName = scriptName;
  const refused = await call('table_create', {
    table: 'sys_script_include',
    fields: { name: scriptName, script: `// ${MARK}`, active: false },
  });
  out('table_create on the Default set', { code: refused.code ?? 'NOT REFUSED' });
  if (refused.ok) {
    created.script = str(refused.data['sysId']);
    created.scriptId = created.script;
  }

  const create = await call('update_set_create', {
    name: `${MARK} M16 ${stamp}`,
    description: `${MARK} created by scripts/pdi-updateset.ts; safe to delete`,
  });
  const set = obj(create.data['updateSet']);
  created.set = str(set['sysId']);
  out('update_set_create', {
    ok: create.ok,
    via: create.data['via'] ?? null,
    state: set['state'] ?? null,
    isDefault: set['isDefault'] ?? null,
    application: obj(set['application'])['scope'] ?? null,
  });
  if (created.set === '') return;

  const afterCreate = await call('update_set_current_get');
  out('create made it current?', {
    current: str(obj(afterCreate.data['updateSet'])['sysId']) === created.set,
  });

  const setCurrent = await call('update_set_set_current', { id: created.set });
  out('update_set_set_current', {
    ok: setCurrent.ok,
    changed: setCurrent.data['changed'],
    preferences: setCurrent.data['preferences'],
  });
  const now = await call('update_set_current_get');
  out('current after set_current', {
    isTestSet: str(obj(now.data['updateSet'])['sysId']) === created.set,
    byScope: list(now.data['byScope']).length,
    metadataWritesAllowed: now.data['metadataWritesAllowed'],
  });

  if (created.script === undefined) {
    const write = await call('table_create', {
      table: 'sys_script_include',
      fields: {
        name: scriptName,
        script: `// ${MARK} test script include, safe to delete\nvar ${scriptName} = {};`,
        description: `${MARK} M16 PDI check`,
        active: false,
      },
    });
    created.script = str(write.data['sysId']);
    out('table_create script include', {
      ok: write.ok,
      code: write.code ?? null,
      tier: write.data['tier'] ?? null,
      landedInTestSet: str(obj(write.data['updateSet'])['sysId']) === created.set,
      updateSetCheck: write.data['updateSetCheck'] ?? null,
      action: write.data['action'] ?? null,
    });
    if (!write.ok) {
      out('mismatch detail', {
        written: write.data['written'] ?? null,
        expectedIsTestSet: str(obj(write.data['expectedUpdateSet'])['sysId']) === created.set,
      });
      if (str(write.data['sysId']) !== '') created.script = str(write.data['sysId']);
    }
  }
  if (created.script === '') return;
  created.scriptId = created.script;

  const update = await call('table_update', {
    table: 'sys_script_include',
    sysId: created.script,
    fields: { description: `${MARK} M16 PDI check (updated)` },
  });
  out('table_update script include', {
    ok: update.ok,
    code: update.code ?? null,
    landedInTestSet: str(obj(update.data['updateSet'])['sysId']) === created.set,
    updateSetCheck: update.data['updateSetCheck'] ?? null,
  });

  const get = await call('update_set_get', { id: created.set });
  out('update_set_get test set', {
    changeCount: get.data['changeCount'],
    countsByType: get.data['countsByType'],
    nameFormat: list(get.data['changes']).map((c) =>
      str(c['name']) === `sys_script_include_${created.script ?? ''}` ? 'table_sysid' : 'other',
    ),
  });

  const del = await confirmed('table_delete', {
    table: 'sys_script_include',
    sysId: created.script,
  });
  out('table_delete script include', {
    ok: del.ok,
    code: del.code ?? null,
    landedInTestSet: str(obj(del.data['updateSet'])['sysId']) === created.set,
    updateSetCheck: del.data['updateSetCheck'] ?? null,
    action: del.data['action'] ?? null,
  });
  if (del.ok) delete created.script;

  const complete = await call('update_set_complete', { id: created.set });
  out('update_set_complete', {
    ok: complete.ok,
    state: complete.data['state'] ?? null,
    wasCurrent: complete.data['wasCurrent'] ?? false,
  });
  const afterComplete = await call('update_set_current_get');
  out('current after complete', {
    stillTestSet: str(obj(afterComplete.data['updateSet'])['sysId']) === created.set,
    state: obj(afterComplete.data['updateSet'])['state'] ?? null,
    metadataWritesAllowed: afterComplete.data['metadataWritesAllowed'],
  });

  const preview = await call('update_set_preview', { remoteUpdateSetId: NO_SUCH_ID });
  out('update_set_preview unknown remote set', { code: preview.code ?? 'OK?' });
}

async function cleanup(): Promise<void> {
  if (!WRITES && !CLEANUP_ONLY) return;
  if (CLEANUP_ONLY) created.noPrefsBefore = true; // the earlier run started with none
  if (created.script !== undefined && created.script !== '') {
    const d = await confirmed('table_delete', {
      table: 'sys_script_include',
      sysId: created.script,
    });
    out('cleanup script include', { ok: d.ok, code: d.code ?? null });
  }
  // This run's set plus any test set an earlier run left behind.
  const found = await call('table_query', {
    table: 'sys_update_set',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
    limit: 10,
  });
  const sets = new Set(list(found.data['records']).map((r) => raw(r['sys_id'])));
  if (created.set !== undefined && created.set !== '') sets.add(created.set);
  for (const id of sets) {
    // Deleting an update set needs the update_set_admin role (its delete ACL has admin_overrides
    // false; read on the PDI 2026-11-22). Without it the set stays and is reported.
    const d = await confirmed('table_delete', { table: 'sys_update_set', sysId: id });
    if (d.code === 'SN_FORBIDDEN')
      out('cleanup update set', 'kept: deleting needs update_set_admin');
    out('cleanup update set', { ok: d.ok, code: d.code ?? null });
    const xml = await call('table_query', {
      table: 'sys_update_xml',
      query: `update_set=${id}`,
      fields: ['sys_id'],
      limit: 50,
    });
    out('leftover sys_update_xml rows', xml.data['count']);
  }
  if (created.scriptId !== undefined && created.scriptId !== '') {
    // Version history of the deleted test script include. The platform refuses to delete these
    // rows (403 for the admin API user, seen on the PDI), so they are only counted.
    const versions = await call('table_query', {
      table: 'sys_update_version',
      query: `name=sys_script_include_${created.scriptId}`,
      fields: ['sys_id'],
      limit: 20,
    });
    out('version rows kept (platform-protected history)', versions.data['count']);
  }
  // Preference rows this run created for the API identity (only when it had none before).
  if (created.noPrefsBefore !== true) {
    out('cleanup preference rows', 'skipped (the identity had preferences before the run)');
    return;
  }
  const prefs = await call('table_query', {
    table: 'sys_user_preference',
    query: 'user=javascript:gs.getUserID()^name=sys_update_set^ORnameSTARTSWITHupdateSetForScope',
    fields: ['sys_id', 'name'],
    limit: 20,
  });
  for (const p of list(prefs.data['records'])) {
    await confirmed('table_delete', { table: 'sys_user_preference', sysId: raw(p['sys_id']) });
  }
  out('cleanup preference rows', list(prefs.data['records']).length);
  const left = await call('table_query', {
    table: 'sys_update_set',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
    limit: 5,
  });
  const scripts = await call('table_query', {
    table: 'sys_script_include',
    query: 'nameSTARTSWITHSwitchboardVerifyM16',
    fields: ['sys_id'],
    limit: 5,
  });
  out('leftovers', { updateSets: left.data['count'], scriptIncludes: scripts.data['count'] });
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
      SWITCHBOARD_TIERS: WRITES || CLEANUP_ONLY ? 'write,elevated' : '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-updateset', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', {
    updateSet: names.filter((n) => n.startsWith('update_set_') || n === 'cicd_progress_get').length,
  });
  try {
    if (!CLEANUP_ONLY) await readChecks();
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
    process.stderr.write(
      `pdi-updateset stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
