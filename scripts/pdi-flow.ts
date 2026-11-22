/**
 * PDI check for M18 (SPEC §8.12): the nine Flow Designer and reporting tools, called through the
 * real `dist/bin.js serve` over stdio. Read only.
 *
 *   npm run build && npm run pdi:flow
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, field names and error
 * codes, no record values. The run stops after the first authentication failure.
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
    out(`${name} ERROR`, {
      code,
      httpStatus: error['httpStatus'] ?? null,
      hint: error['hint'] ?? null,
    });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data, code };
  }
  return { ok: true, data };
}

const str = (v: unknown): string => {
  if (typeof v === 'string') return v;
  if (v !== null && typeof v === 'object') {
    const value = (v as { value?: unknown }).value;
    return typeof value === 'string' ? value : '';
  }
  return '';
};
const list = (v: unknown): Array<Record<string, unknown>> =>
  Array.isArray(v) ? (v as Array<Record<string, unknown>>) : [];
const keys = (o: unknown): string[] =>
  o !== null && typeof o === 'object' ? Object.keys(o as object).sort() : [];

async function flowChecks(): Promise<void> {
  const flows = await call('flow_list', { kind: 'flow', active: true, limit: 5 });
  const rows = list(flows.data['records']);
  out('flow_list', {
    count: flows.data['count'],
    nextOffset: flows.data['nextOffset'] ?? null,
    keys: keys(rows[0]),
  });
  const sub = await call('flow_list', { kind: 'subflow', scope: 'global', limit: 3 });
  out('flow_list subflow global', { count: sub.data['count'] });
  const search = await call('flow_list', { text: 'approval', limit: 3 });
  out('flow_list text', { count: search.data['count'] });

  // flow_get on listed flows until one with steps turns up.
  const candidates = list(
    (await call('flow_list', { active: true, kind: 'flow', limit: 40 })).data['records'],
  );
  let shown = false;
  for (const candidate of candidates) {
    const get = await call('flow_get', { id: str(candidate['sys_id']) });
    if (!get.ok || (get.data['stepCount'] as number) === 0) continue;
    const triggers = list(get.data['triggers']);
    const steps = list(get.data['steps']);
    out('flow_get', {
      keys: keys(get.data['flow']),
      kind: str((get.data['flow'] as Record<string, unknown>)['type']),
      triggers: triggers.length,
      triggerKeys: keys(triggers[0]),
      steps: get.data['stepCount'],
      stepKinds: [...new Set(steps.map((x) => str(x['kind'])))],
      stepKeys: keys(steps[0]),
      nested: steps.filter((x) => str(x['parentUiId']) !== '').length,
      inputs: list(get.data['inputs']).length,
      outputs: list(get.data['outputs']).length,
      truncated: get.data['truncated'] ?? false,
    });
    shown = true;
    break;
  }
  if (!shown) out('flow_get', 'no listed flow had steps');
  // The id of an action type is not a flow.
  const missing = await call('flow_get', { id: '0'.repeat(32) });
  out('flow_get unknown', { code: missing.code ?? null });

  const execs = await call('flow_execution_list', { limit: 3 });
  const execRows = list(execs.data['records']);
  out('flow_execution_list', { count: execs.data['count'], keys: keys(execRows[0]) });
  const errs = await call('flow_execution_list', { errorsOnly: true, limit: 3 });
  out('flow_execution_list errorsOnly', { count: errs.data['count'] });
  const since = await call('flow_execution_list', {
    since: '2026-01-01',
    state: 'COMPLETE',
    limit: 1,
  });
  out('flow_execution_list since', { count: since.data['count'] });
  const byFlow = await call('flow_execution_list', {
    flowId: str(execRows[0]?.['flow']) || undefined,
    limit: 2,
  });
  out('flow_execution_list flowId', { count: byFlow.data['count'] });

  // An execution with log lines, if any: the logs hang off the context.
  const logged = await call('table_query', {
    table: 'sys_flow_log',
    fields: ['context'],
    limit: 1,
    displayValue: 'raw',
  });
  const ctxId = str(list(logged.data['records'])[0]?.['context']) || str(execRows[0]?.['sys_id']);
  if (ctxId !== '') {
    const one = await call('flow_execution_get', { contextId: ctxId });
    const logs = list(one.data['logs']);
    out('flow_execution_get', {
      ok: one.ok,
      keys: keys(one.data['execution']),
      logCount: one.data['logCount'],
      logKeys: keys(logs[0]),
    });
  }
  const noExec = await call('flow_execution_get', { contextId: '0'.repeat(32) });
  out('flow_execution_get unknown', { code: noExec.code ?? null });

  const actions = await call('flow_action_list', { text: 'record', limit: 3 });
  out('flow_action_list', {
    count: actions.data['count'],
    keys: keys(list(actions.data['records'])[0]),
  });
}

async function reportChecks(): Promise<void> {
  const reports = await call('report_list', { limit: 3 });
  out('report_list', {
    count: reports.data['count'],
    keys: keys(list(reports.data['records'])[0]),
  });
  const onTable = await call('report_list', { table: 'incident', limit: 3 });
  out('report_list incident', { count: onTable.data['count'] });

  for (const type of ['bar', 'pie', 'list', 'single_score', 'trend']) {
    const q = await call('table_query', {
      table: 'sys_report',
      query: `type=${type}^source_type=table`,
      fields: ['sys_id', 'filter'],
      limit: 25,
      displayValue: 'raw',
    });
    const rows = list(q.data['records']).filter((r) => !str(r['filter']).includes('javascript:'));
    if (rows.length === 0) {
      out(`report type ${type}`, 'none on the PDI');
      continue;
    }
    let reported = false;
    for (const pick of rows.slice(0, 6)) {
      const id = str(pick['sys_id']);
      const get = await call('report_get', { id });
      const run = await call('report_run', { id, limit: 5 });
      if (!run.ok && run.code === 'REPORT_UNSUPPORTED' && type !== 'trend') continue;
      out(`report ${type}`, {
        runnable: get.data['runnable'],
        reason: get.data['unsupportedReason'] ?? null,
        getKeys: keys(get.data['record']),
        ok: run.ok,
        code: run.code ?? null,
        runKeys: keys(run.data),
        aggregate: run.data['aggregate'] ?? null,
        groups: run.data['groupCount'] ?? null,
        count: run.data['count'] ?? null,
        total: run.data['total'] ?? null,
        stats: run.data['stats'] ?? null,
      });
      reported = true;
      break;
    }
    if (!reported) out(`report ${type}`, 'every sampled report was REPORT_UNSUPPORTED');
  }

  // A report whose filter has a javascript: value must be refused.
  const scripted = await call('table_query', {
    table: 'sys_report',
    query: 'source_type=table^typeINbar,pie,list,donut',
    fields: ['sys_id', 'filter'],
    limit: 100,
    displayValue: 'raw',
  });
  const scriptedId = str(
    list(scripted.data['records']).find((r) => str(r['filter']).includes('javascript:'))?.[
      'sys_id'
    ],
  );
  if (scriptedId !== '') {
    const run = await call('report_run', { id: scriptedId });
    out('report_run scripted filter', { code: run.code ?? null });
  } else {
    out('report_run scripted filter', 'none on the PDI');
  }
  const none = await call('report_get', { id: '0'.repeat(32) });
  out('report_get unknown', { code: none.code ?? null });
}

async function paChecks(): Promise<void> {
  const scored = await call('table_aggregate', {
    table: 'pa_scores',
    groupBy: ['indicator'],
    orderBy: { by: 'count', desc: true },
    limit: 1,
  });
  const scoredGroup = list(scored.data['groups'])[0]?.['group'] as
    Record<string, unknown> | undefined;
  const scoresTotal = await call('table_aggregate', { table: 'pa_scores' });
  out('pa_scores', {
    total: (scoresTotal.data['stats'] as Record<string, unknown> | undefined)?.['count'] ?? null,
  });
  const ind = await call('table_query', {
    table: 'pa_indicators',
    fields: ['sys_id'],
    limit: 1,
    displayValue: 'raw',
  });
  const indicator =
    str(scoredGroup?.['indicator']) || str(list(ind.data['records'])[0]?.['sys_id']);
  const brk = await call('table_query', {
    table: 'pa_breakdowns',
    fields: ['sys_id'],
    limit: 1,
    displayValue: 'raw',
  });
  const breakdown = str(list(brk.data['records'])[0]?.['sys_id']);
  out('pa ids', { indicator: indicator !== '', breakdown: breakdown !== '' });
  if (indicator === '') return;
  const plain = await call('pa_scorecard_get', { indicator });
  const cards = list(plain.data['scorecards']);
  out('pa_scorecard_get', {
    ok: plain.ok,
    code: plain.code ?? null,
    count: plain.data['count'] ?? null,
    keys: keys(cards[0]),
  });
  const period = await call('pa_scorecard_get', {
    indicator,
    period: { from: '2026-10-01', to: '2026-11-22' },
  });
  out('pa_scorecard_get period', {
    ok: period.ok,
    code: period.code ?? null,
    count: period.data['count'] ?? null,
  });
  if (breakdown !== '') {
    const split = await call('pa_scorecard_get', { indicator, breakdown });
    out('pa_scorecard_get breakdown', {
      ok: split.ok,
      code: split.code ?? null,
      count: split.data['count'] ?? null,
    });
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
    args: ['dist/bin.js', 'serve', '--profile', 'developer', '--log-level', 'info'],
    env: {
      ...(process.env as Record<string, string>),
      SN_ENVIRONMENT: 'development',
      SWITCHBOARD_TIERS: '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-flow', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  out('protocol', client.getNegotiatedProtocolVersion());
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('tools', {
    flow: names.filter((n) => n.startsWith('flow_')).length,
    reporting: names.filter((n) => n.startsWith('report_') || n.startsWith('pa_')).length,
  });
  try {
    await flowChecks();
    await reportChecks();
    await paChecks();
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
    process.stderr.write(`pdi-flow stopped: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
