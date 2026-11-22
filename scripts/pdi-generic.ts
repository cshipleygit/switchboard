/**
 * Read-only PDI check for M10 (SPEC §8.2): the ten generic read tools, called through the real
 * `dist/bin.js serve` over stdio with the SDK client.
 *
 *   npm run build && npm run pdi:generic
 *
 * Host-locked: it exits before starting the server unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Only GET requests are made (every tool here is
 * read-only), the output lists counts, field names and error codes, no record values, and the
 * run stops after the first authentication failure (no second login attempt).
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';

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

const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];

async function run(): Promise<void> {
  const keys = (o: Record<string, unknown>): string[] => Object.keys(o).sort();

  const find = await call('table_find', { text: 'incident', limit: 5 });
  out('table_find', { count: find.data['count'], total: find.data['total'] ?? null });

  const schema = await call('table_schema', { table: 'incident' });
  const fields = list(schema.data['fields']);
  out('table_schema', {
    hierarchy: schema.data['hierarchy'],
    fieldCount: schema.data['fieldCount'],
    truncated: schema.data['truncated'] ?? false,
    hasNumber: fields.some((f) => f['name'] === 'number'),
    caller: fields.find((f) => f['name'] === 'caller_id') ?? null,
    firstKeys: fields[0] === undefined ? [] : keys(fields[0]),
  });

  const query = await call('table_query', {
    table: 'incident',
    query: 'active=true',
    orderBy: { field: 'number', desc: true },
    fields: ['sys_id', 'number', 'state', 'priority', 'caller_id'],
    limit: 3,
    includeTotal: true,
  });
  const rows = list(query.data['records']);
  out('table_query', {
    count: query.data['count'],
    total: query.data['total'] ?? null,
    nextOffset: query.data['nextOffset'] ?? null,
    recordKeys: rows[0] === undefined ? [] : keys(rows[0]),
    stateShape: typeof rows[0]?.['state'],
  });
  const first = rows[0];
  const sysId = typeof first?.['sys_id'] === 'string' ? first['sys_id'] : undefined;
  const number = typeof first?.['number'] === 'string' ? first['number'] : undefined;

  const bogus = await call('table_query', {
    table: 'incident',
    query: 'no_such_field_x=1',
    limit: 1,
    includeTotal: true,
  });
  out('table_query with an unknown query field (ServiceNow ignores it)', {
    total: bogus.data['total'] ?? null,
  });

  const missing = await call('table_query', { table: 'u_switchboard_no_such_table' });
  out('table_query unknown table', { code: missing.code ?? null });

  if (sysId !== undefined) {
    const get = await call('table_get', {
      table: 'incident',
      sysId,
      fields: ['number', 'short_description', 'state'],
    });
    out('table_get', { recordKeys: keys((get.data['record'] ?? {}) as Record<string, unknown>) });

    if (number !== undefined) {
      const lookup = await call('record_lookup', { table: 'incident', value: number });
      out('record_lookup number', {
        sameSysId: lookup.data['sysId'] === sysId,
        matchedOn: lookup.data['matchedOn'],
      });
    }
    const byId = await call('record_lookup', { table: 'incident', value: sysId });
    out('record_lookup sys_id', { matchedOn: byId.data['matchedOn'] ?? null });
  }
  const user = await call('record_lookup', { table: 'sys_user', value: 'System Administrator' });
  out('record_lookup display value', {
    ok: user.ok,
    code: user.code ?? null,
    matchedOn: user.data['matchedOn'] ?? null,
  });

  const agg = await call('table_aggregate', {
    table: 'incident',
    groupBy: ['priority'],
    avg: ['reassignment_count'],
    orderBy: { by: 'count', desc: true },
  });
  const groups = list(agg.data['groups']);
  out('table_aggregate', {
    groupCount: agg.data['groupCount'],
    counts: groups.map((g) => (g['stats'] as Record<string, unknown>)['count']),
    statKeys: groups[0] === undefined ? [] : keys(groups[0]['stats'] as Record<string, unknown>),
  });
  const having = await call('table_aggregate', {
    table: 'incident',
    groupBy: ['priority'],
    having: 'count^*^>^10',
  });
  out('table_aggregate having', {
    groupCount: having.data['groupCount'] ?? null,
    code: having.code ?? null,
  });

  for (const [table, field] of [
    ['incident', 'state'],
    ['incident', 'priority'],
    ['incident', 'short_description'],
  ] as const) {
    const choices = await call('choice_list', { table, field });
    out(`choice_list ${table}.${field}`, {
      count: choices.data['count'] ?? null,
      code: choices.code ?? null,
    });
  }

  const pw = await call('table_query', {
    table: 'sys_user',
    fields: ['user_name', 'user_password'],
    limit: 1,
    displayValue: 'raw',
  });
  const pwValue = list(pw.data['records'])[0]?.['user_password'];
  out('password redaction (table_query sys_user.user_password)', {
    redacted: pwValue === '[REDACTED]',
  });

  // A record with journal entries: find one through the journal table itself.
  const j = await call('table_query', {
    table: 'sys_journal_field',
    query: 'name=incident',
    fields: ['element_id'],
    limit: 1,
    displayValue: 'raw',
  });
  const journalId = list(j.data['records'])[0]?.['element_id'];
  if (typeof journalId === 'string') {
    const journal = await call('journal_list', { table: 'incident', sysId: journalId, limit: 5 });
    const entries = list(journal.data['entries']);
    out('journal_list', {
      count: journal.data['count'],
      total: journal.data['total'] ?? null,
      types: [...new Set(entries.map((e) => e['type']))],
      entryKeys: entries[0] === undefined ? [] : keys(entries[0]),
    });
    const onTask = await call('journal_list', { table: 'task', sysId: journalId, limit: 5 });
    out('journal_list with the parent table name (task)', { count: onTask.data['count'] ?? null });
  } else {
    out('journal_list', 'no incident journal entries found');
  }

  const atts = await call('attachment_list', { limit: 5 });
  const attachments = list(atts.data['attachments']);
  out('attachment_list', {
    count: atts.data['count'],
    total: atts.data['total'] ?? null,
    keys: attachments[0] === undefined ? [] : keys(attachments[0]),
  });
  const small = attachments.find(
    (a) => typeof a['sizeBytes'] === 'number' && a['sizeBytes'] <= 200_000,
  );
  if (small !== undefined) {
    const forRecord = await call('attachment_list', {
      table: String(small['table']),
      sysId: String(small['tableSysId']),
    });
    out('attachment_list by record', { count: forRecord.data['count'] });
    const dl = await call('attachment_download', { attachmentId: String(small['sysId']) });
    out('attachment_download', {
      ok: dl.ok,
      code: dl.code ?? null,
      encoding: dl.data['encoding'] ?? null,
      sizeMatches: dl.data['sizeBytes'] === small['sizeBytes'],
      contentType: dl.data['contentType'] ?? null,
    });
    const tooSmall = await call('attachment_download', {
      attachmentId: String(small['sysId']),
      maxBytes: 1,
    });
    out('attachment_download maxBytes=1', { code: tooSmall.code ?? null });
  } else {
    out('attachment_download', 'no attachment of 200 KB or less on the PDI');
  }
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
    env: process.env as Record<string, string>,
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-generic', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  try {
    await run();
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
      `pdi-generic stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
