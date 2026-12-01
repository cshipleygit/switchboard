/**
 * PDI check for M27 (SPEC §11.4 item 4): `atf_test_run` through the real `dist/bin.js serve` over
 * stdio.
 *
 *   npm run build && npm run pdi:atf:test-run
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI. Credentials
 * come from the environment (`node --env-file=.env`) and are never printed. Output lists codes,
 * statuses, counts and record names only.
 *
 * In the reused `[switchboard-verify]` update set, builds an active `[switchboard-verify] M27
 * single` test (one server-side Record Insert of an incident, which ATF rolls back). Runs it with
 * `atf_test_run` and checks: the current update set is still the verify set and recorded nothing
 * new; the temporary suite and its link landed in switchboard's scratch set. Polls
 * `atf_run_status` every 10 s, reads `atf_run_results` and checks: `tempSuiteCleanup` deleted the
 * suite, the link is gone too (cascade), the suite result and the test result are still there.
 * Clean-up deletes the run's result rows, the step and the test, completes the verify set again
 * and removes preference rows it added. The scratch set stays (switchboard reuses it).
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M27';
const SCRATCH = '[switchboard-tmp] ATF runs';
const POLL_MS = 10_000;
const MAX_POLLS = 36;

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
    out(`${name} ERROR`, {
      code,
      httpStatus: error['httpStatus'] ?? null,
      message: typeof error['message'] === 'string' ? error['message'].slice(0, 300) : null,
    });
    if (code === 'AUTH_FAILED' || code === 'AUTH_REQUIRED') {
      throw new Error(`${code}: stopping (no second login attempt)`);
    }
    return { ok: false, data: error, code };
  }
  return { ok: true, data };
}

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
const raw = (v: unknown): string => (typeof v === 'string' ? v : str(obj(v)['value']));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function count(table: string, query: string): Promise<number> {
  const r = await call('table_aggregate', { table, query, count: true });
  return r.ok ? Number(obj(r.data['stats'])['count'] ?? -1) : -1;
}

async function rows(table: string, query: string, fields: string[]) {
  return list((await call('table_query', { table, query, fields, limit: 20 })).data['records']);
}

const state = {
  set: '',
  setWasComplete: false,
  noPrefsBefore: false,
  test: '',
  suiteResult: '',
};

async function prepareUpdateSet(): Promise<boolean> {
  const before = await call('update_set_current_get');
  state.noPrefsBefore =
    before.data['updateSet'] === null && list(before.data['byScope']).length === 0;
  const found = await rows(
    'sys_update_set',
    'nameSTARTSWITH[switchboard-verify]^application=global^ORDERBYDESCsys_created_on',
    ['sys_id', 'state'],
  );
  const usable = found.find((r) => ['in progress', 'complete'].includes(raw(r['state'])));
  if (usable === undefined) {
    out('update set', 'no reusable [switchboard-verify] update set; stopping');
    return false;
  }
  state.set = raw(usable['sys_id']);
  state.setWasComplete = raw(usable['state']) === 'complete';
  if (state.setWasComplete) {
    const reopen = await call('table_update', {
      table: 'sys_update_set',
      sysId: state.set,
      fields: { state: 'in progress' },
    });
    if (!reopen.ok) return false;
  }
  return (await call('update_set_set_current', { id: state.set })).ok;
}

async function check(): Promise<void> {
  const field = await rows('sys_dictionary', 'name=sys_atf_test_suite^element=name', [
    'max_length',
  ]);
  out('sys_atf_test_suite.name max_length', raw(field[0]?.['max_length']));

  const test = await call('atf_test_create', {
    name: `${MARK} single`,
    description: `${MARK} created by scripts/pdi-atf-test-run.ts; safe to delete`,
    steps: [
      {
        stepConfig: 'Record Insert',
        inputs: {
          table: 'incident',
          field_values: { short_description: `${MARK} ATF insert` },
          enforce_security: false,
        },
        description: `${MARK} insert`,
      },
    ],
  });
  state.test = str(test.data['sysId']);
  out('test created', { ok: test.ok });
  if (!test.ok) return;

  const xmlBefore = await count('sys_update_xml', `update_set=${state.set}`);
  const run = await call('atf_test_run', { testId: state.test });
  out('atf_test_run', {
    ok: run.ok,
    tempSuite: str(obj(run.data['tempSuite'])['name']),
    scratchUpdateSet: str(obj(run.data['scratchUpdateSet'])['name']),
    status: run.data['statusLabel'],
    sweep: run.data['sweep'] ?? null,
  });
  if (!run.ok) return;
  const tempId = str(obj(run.data['tempSuite'])['sysId']);
  const scratchId = str(obj(run.data['scratchUpdateSet'])['sysId']);

  const now = await call('update_set_current_get');
  out('current update set after the run call', {
    stillVerifySet: str(obj(now.data['updateSet'])['sysId']) === state.set,
    newRowsInVerifySet: (await count('sys_update_xml', `update_set=${state.set}`)) - xmlBefore,
  });
  const scratchLatest = async () =>
    (
      await rows('sys_update_xml', `update_set=${scratchId}^ORDERBYDESCsys_recorded_at`, [
        'type',
        'action',
      ])
    )
      .slice(0, 6)
      .map((r) => `${raw(r['type'])} ${raw(r['action'])}`);
  out('scratch set, latest rows after the run call', await scratchLatest());

  let resultId = '';
  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(POLL_MS);
    const s = await call('atf_run_status', { progressId: str(run.data['progressId']) });
    if (s.data['done'] === true) {
      resultId = str(s.data['resultId']);
      out('run finished', { status: s.data['statusLabel'], polls: i + 1 });
      break;
    }
  }
  if (resultId === '') {
    out('run', 'did not finish in time; the next atf_test_run sweeps the temporary suite');
    return;
  }
  state.suiteResult = resultId;

  const results = await call('atf_run_results', { resultId, failedOnly: false });
  out('atf_run_results', {
    ok: results.ok,
    suiteStatus: str(obj(results.data['suite'])['status']),
    tests: list(results.data['tests']).map((t) => [str(t['testName']), str(t['status'])]),
    tempSuiteCleanup: results.data['tempSuiteCleanup'] ?? null,
  });

  const suite = await call('table_get', { table: 'sys_atf_test_suite', sysId: tempId });
  const suiteResult = await call('table_get', {
    table: 'sys_atf_test_suite_result',
    sysId: resultId,
    fields: ['status', 'test_suite'],
  });
  out('after cleanup', {
    suiteGone: suite.code === 'NOT_FOUND',
    linksLeft: await count('sys_atf_test_suite_test', `test_suite=${tempId}`),
    suiteResultKept: suiteResult.ok,
    suiteResultStatus: raw(obj(suiteResult.data['record'])['status']),
    suiteResultSuiteField:
      raw(obj(suiteResult.data['record'])['test_suite']) === '' ? 'empty' : 'still set',
    testResultsKept: await count('sys_atf_test_result', `parent=${resultId}`),
    scratchSetLatest: await scratchLatest(),
    newRowsInVerifySet: (await count('sys_update_xml', `update_set=${state.set}`)) - xmlBefore,
    currentIsVerifySet:
      str(obj((await call('update_set_current_get')).data['updateSet'])['sysId']) === state.set,
  });
}

async function cleanup(): Promise<void> {
  if (state.suiteResult !== '') {
    for (const r of await rows('sys_atf_test_result', `parent=${state.suiteResult}`, ['sys_id'])) {
      for (const item of await rows('sys_atf_test_result_item', `test_result=${raw(r['sys_id'])}`, [
        'sys_id',
      ])) {
        await confirmed('table_delete', {
          table: 'sys_atf_test_result_item',
          sysId: raw(item['sys_id']),
        });
      }
      await confirmed('table_delete', { table: 'sys_atf_test_result', sysId: raw(r['sys_id']) });
    }
    await confirmed('table_delete', {
      table: 'sys_atf_test_suite_result',
      sysId: state.suiteResult,
    });
  }
  if (state.test !== '') {
    const got = await call('atf_test_get', { id: state.test });
    if (str(got.data['name']).startsWith(MARK) || got.ok) {
      for (const s of list(got.data['steps'])) {
        await confirmed('atf_step_remove', { stepId: str(s['sysId']) });
      }
      await confirmed('table_delete', { table: 'sys_atf_test', sysId: state.test });
    }
  }
  if (state.set !== '') {
    out('complete verify update set', (await call('update_set_complete', { id: state.set })).ok);
  }
  if (state.noPrefsBefore) {
    for (const p of await rows(
      'sys_user_preference',
      'user=javascript:gs.getUserID()^name=sys_update_set^ORnameSTARTSWITHupdateSetForScope',
      ['sys_id'],
    )) {
      await confirmed('table_delete', { table: 'sys_user_preference', sysId: raw(p['sys_id']) });
    }
  }
  out('leftovers', {
    tests: await count('sys_atf_test', `nameSTARTSWITH${MARK}`),
    tempSuites: await count('sys_atf_test_suite', 'nameSTARTSWITH[switchboard-tmp]'),
    incidents: await count('incident', `short_descriptionSTARTSWITH${MARK}`),
    scratchSets: await count('sys_update_set', `name=${SCRATCH}`),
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
    args: ['dist/bin.js', 'serve', '--profile', 'admin', '--log-level', 'info'],
    env: {
      ...(process.env as Record<string, string>),
      SN_ENVIRONMENT: 'development',
      SWITCHBOARD_TIERS: 'write,atf,elevated',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-atf-test-run', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('atf_test_run listed', names.includes('atf_test_run'));
  try {
    if (await prepareUpdateSet()) await check();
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
      `pdi-atf-test-run stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
