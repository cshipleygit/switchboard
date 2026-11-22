/**
 * PDI check for M11 (SPEC §8.2 write tools), through the real `dist/bin.js serve` over stdio.
 *
 *   npm run build && npx tsc -p tsconfig.scripts.json
 *   node --env-file=<path to .env> build/scripts/pdi-generic-write.js
 *
 * Host-locked: it exits before starting the server unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=<.env>`) and are never printed. The server runs with tier `write` only, on
 * environment `development` (the PDI), so cmdb/elevated/ATF tables are refused before sending.
 *
 * Writes: one `[switchboard-verify]` incident is created, updated and deleted, and one text
 * attachment is uploaded to it and deleted. Cleanup runs in `finally`, and a last query checks
 * that no `[switchboard-verify]` incident is left. The output lists outcomes, field names and
 * error codes, no record values. It stops after the first authentication failure.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const PREFIX = '[switchboard-verify]';
const ATTACHMENT_TEXT = `${PREFIX} M11 attachment check`;

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}

interface Outcome {
  readonly ok: boolean;
  readonly data: Record<string, unknown>;
  readonly code?: string;
}

let client: Client;
/** Set after a 401: nothing more is sent, not even the cleanup (account lockout). */
let authFailed = false;

async function call(name: string, args: Record<string, unknown> = {}): Promise<Outcome> {
  const res = await client.callTool({ name, arguments: args });
  const data = (res.structuredContent ?? {}) as Record<string, unknown>;
  if (res.isError === true) {
    const error = (data['error'] ?? {}) as Record<string, unknown>;
    const code = typeof error['code'] === 'string' ? error['code'] : 'PROTOCOL_ERROR';
    out(`${name} ERROR`, { code, httpStatus: error['httpStatus'] ?? null });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      authFailed = true;
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data, code };
  }
  return { ok: true, data };
}

/** Calls a tool that asks for confirmation, then repeats it with the token (the check is the user). */
async function confirmed(name: string, args: Record<string, unknown>): Promise<Outcome> {
  const first = await call(name, args);
  out(`${name} first call`, {
    status: first.data['status'] ?? null,
    code: first.code ?? null,
    hasSummary: typeof first.data['summary'] === 'string',
  });
  if (first.data['status'] !== 'confirmation_required') return first;
  return call(name, { ...args, confirmToken: first.data['confirmToken'] });
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const keys = (o: unknown): string[] =>
  o !== null && typeof o === 'object' ? Object.keys(o as object).sort() : [];

const state = {
  incident: undefined as string | undefined,
  attachment: undefined as string | undefined,
};

async function run(): Promise<void> {
  // Update-set stub (read-only): what the identity's current-update-set preference looks like.
  const pref = await call('table_query', {
    table: 'sys_user_preference',
    query: 'user=javascript:gs.getUserID()^name=sys_update_set',
    fields: ['value'],
    limit: 5,
  });
  const prefRows = Array.isArray(pref.data['records'])
    ? (pref.data['records'] as Array<Record<string, unknown>>)
    : [];
  const prefValue = str(prefRows[0]?.['value']);
  out('sys_update_set preference (read-only)', {
    rows: prefRows.length,
    valueIsSysId: prefValue !== undefined && /^[0-9a-f]{32}$/.test(prefValue),
  });
  if (prefValue !== undefined && /^[0-9a-f]{32}$/.test(prefValue)) {
    const set = await call('table_get', {
      table: 'sys_update_set',
      sysId: prefValue,
      fields: ['is_default', 'state'],
      displayValue: 'raw',
    });
    const rec = (set.data['record'] ?? {}) as Record<string, unknown>;
    out('current update set (read-only)', {
      isDefault: rec['is_default'] ?? null,
      state: rec['state'] ?? null,
    });
  }

  // sysparm_fields with a field the table lacks (`number` on sys_user), as the writes send it.
  const users = await call('table_query', {
    table: 'sys_user',
    query: 'active=true',
    fields: ['sys_id'],
    limit: 1,
  });
  const userId = str(
    (Array.isArray(users.data['records'])
      ? (users.data['records'] as Array<Record<string, unknown>>)
      : [])[0]?.['sys_id'],
  );
  if (userId !== undefined) {
    const get = await call('table_get', {
      table: 'sys_user',
      sysId: userId,
      fields: ['sys_id', 'number'],
    });
    out('sysparm_fields with an unknown field (read-only)', {
      ok: get.ok,
      recordKeys: keys(get.data['record']),
    });
  }

  // Refusals: none of these reach ServiceNow as a write.
  const refusals: Array<[string, Record<string, unknown>]> = [
    ['denylist', { table: 'sys_user_has_password', fields: { password: 'x' } }],
    ['password field', { table: 'sys_user', fields: { user_name: 'x', user_password: 'x' } }],
    ['system field', { table: 'incident', fields: { sys_class_name: 'problem' } }],
    ['cmdb tier off', { table: 'cmdb_ci_linux_server', fields: { name: 'x' } }],
    ['elevated tier off', { table: 'sys_script_include', fields: { name: 'x' } }],
    ['atf tier off', { table: 'sys_atf_test', fields: { name: 'x' } }],
  ];
  for (const [label, args] of refusals) {
    const r = await call('table_create', args);
    out(`refusal: ${label}`, { ok: r.ok, code: r.code ?? null });
  }

  // table_create
  const created = await call('table_create', {
    table: 'incident',
    fields: {
      short_description: `${PREFIX} M11 generic write check`,
      description: 'Created by the switchboard M11 PDI check; deleted at the end of the run.',
      urgency: '3',
      impact: '3',
    },
  });
  state.incident = str(created.data['sysId']);
  const record = (created.data['record'] ?? {}) as Record<string, unknown>;
  out('table_create', {
    ok: created.ok,
    code: created.code ?? null,
    tier: created.data['tier'] ?? null,
    hasSysId: state.incident !== undefined,
    numberLooksRight: /^INC\d+$/.test(str(record['number']) ?? ''),
    recordKeys: keys(record),
    urgencyShape: typeof record['urgency'],
  });
  if (state.incident === undefined) return;
  const sysId = state.incident;

  // table_update
  const updated = await call('table_update', {
    table: 'incident',
    sysId,
    fields: { short_description: `${PREFIX} M11 generic write check (updated)`, urgency: '2' },
  });
  const after = await call('table_get', {
    table: 'incident',
    sysId,
    fields: ['short_description', 'urgency'],
    displayValue: 'raw',
  });
  const afterRec = (after.data['record'] ?? {}) as Record<string, unknown>;
  out('table_update', {
    ok: updated.ok,
    code: updated.code ?? null,
    recordKeys: keys(updated.data['record']),
    readBackUrgency: afterRec['urgency'] ?? null,
    readBackUpdated: (str(afterRec['short_description']) ?? '').endsWith('(updated)'),
  });

  // attachment_upload, then read it back
  const upload = await call('attachment_upload', {
    table: 'incident',
    sysId,
    fileName: 'switchboard-verify.txt',
    contentType: 'text/plain',
    text: ATTACHMENT_TEXT,
  });
  const att = (upload.data['attachment'] ?? {}) as Record<string, unknown>;
  state.attachment = str(att['sysId']);
  out('attachment_upload', {
    ok: upload.ok,
    code: upload.code ?? null,
    keys: keys(att),
    sizeMatches: att['sizeBytes'] === Buffer.byteLength(ATTACHMENT_TEXT, 'utf8'),
    tableMatches: att['table'] === 'incident' && att['tableSysId'] === sysId,
    contentType: att['contentType'] ?? null,
  });
  const listed = await call('attachment_list', { table: 'incident', sysId });
  out('attachment_list after upload', { count: listed.data['count'] ?? null });
  if (state.attachment !== undefined) {
    const dl = await call('attachment_download', { attachmentId: state.attachment });
    out('attachment_download', {
      ok: dl.ok,
      contentMatches: dl.data['content'] === ATTACHMENT_TEXT,
    });

    // attachment_delete (confirmation, then the token)
    const del = await confirmed('attachment_delete', { attachmentId: state.attachment });
    out('attachment_delete', {
      ok: del.ok,
      deleted: del.data['deleted'] ?? null,
      tier: del.data['tier'] ?? null,
    });
    if (del.data['deleted'] === true) state.attachment = undefined;
    const relisted = await call('attachment_list', { table: 'incident', sysId });
    out('attachment_list after delete', { count: relisted.data['count'] ?? null });
  }

  // table_delete (confirmation, then the token)
  const removed = await confirmed('table_delete', { table: 'incident', sysId });
  out('table_delete', { ok: removed.ok, deleted: removed.data['deleted'] ?? null });
  if (removed.data['deleted'] === true) state.incident = undefined;
  const gone = await call('table_get', { table: 'incident', sysId, fields: ['sys_id'] });
  out('table_get after delete', { code: gone.code ?? null });
}

async function cleanup(): Promise<void> {
  if (authFailed) {
    out('cleanup skipped after an auth failure; left behind', {
      incident: state.incident !== undefined,
      attachment: state.attachment !== undefined,
    });
    return;
  }
  if (state.attachment !== undefined) {
    const r = await confirmed('attachment_delete', { attachmentId: state.attachment });
    out('cleanup attachment', { deleted: r.data['deleted'] ?? null, code: r.code ?? null });
  }
  if (state.incident !== undefined) {
    const r = await confirmed('table_delete', { table: 'incident', sysId: state.incident });
    out('cleanup incident', { deleted: r.data['deleted'] ?? null, code: r.code ?? null });
  }
  const left = await call('table_query', {
    table: 'incident',
    query: `short_descriptionSTARTSWITH${PREFIX}`,
    fields: ['sys_id'],
    limit: 5,
    includeTotal: true,
  });
  out('leftover [switchboard-verify] incidents', {
    ok: left.ok,
    code: left.code ?? null,
    total: left.data['total'] ?? null,
  });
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
    args: ['dist/bin.js', 'serve', '--log-level', 'info'],
    env: {
      ...(process.env as Record<string, string>),
      SN_ENVIRONMENT: 'development',
      SWITCHBOARD_TIERS: 'write',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-generic-write', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  try {
    await run();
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
      `pdi-generic-write stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
