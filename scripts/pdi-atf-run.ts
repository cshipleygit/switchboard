/**
 * PDI check for M21 (SPEC §11.4, §11.6): ATF suite runs, run status and run results, called
 * through the real `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:atf:run                  # build, run, read, clean up
 *   npm run build && npm run pdi:atf:run -- --keep           # build only, keep the records
 *   npm run build && npm run pdi:atf:run -- --cleanup-only   # delete what --keep or a crash left
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists codes, statuses, counts and the
 * names of the test records only.
 *
 * Builds, in the reused `[switchboard-verify]` update set: an active `[switchboard-verify] M21
 * pass` test (Record Insert of an incident, then a Record Validation of that record via the insert's
 * record_id) and an active `[switchboard-verify] M21 fail` test (a Record Query for a record that
 * doesn't exist), both server-only, linked to a `[switchboard-verify] M21 suite`. Runs the suite
 * with atf_suite_run, polls atf_run_status every 10 s (also cicd_progress_get once), then reads
 * atf_run_results (failed only, then everything with steps) and checks that the resultId is the
 * sys_atf_test_suite_result sys_id. ATF rolls back the inserted incident after each test.
 * Clean-up deletes the suite, the tests and the result rows of this run (by sys_id, re-checked
 * by name), completes the update set again and removes the preference rows it added.
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M21';
const CLEANUP_ONLY = process.argv.includes('--cleanup-only');
/** Build the tests and suite, don't run them, keep everything (then `--cleanup-only`). */
const KEEP = process.argv.includes('--keep');
/** Build a UI catalog test instead (needs a client test runner open in a browser). */
const CATALOG = process.argv.includes('--catalog');
const CATALOG_ITEM = 'Standard Laptop';
const STATE_FILE = 'build/pdi-atf-run.state.json';
const SYS_ID = /^[0-9a-f]{32}$/;
const POLL_MS = 10_000;
// 6 minutes; UI (catalog) runs wait for a scheduled runner to pick the suite up: 15 minutes.
const MAX_POLLS = process.argv.includes('--catalog') ? 90 : 36;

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

interface Created {
  set?: string;
  setWasComplete?: boolean;
  noPrefsBefore?: boolean;
  tests: string[];
  suites: string[];
  suiteResults: string[];
}
let created: Created = { tests: [], suites: [], suiteResults: [] };
const save = () => writeFileSync(STATE_FILE, JSON.stringify(created));

async function prepareUpdateSet(): Promise<boolean> {
  const before = await call('update_set_current_get');
  created.noPrefsBefore =
    before.data['updateSet'] === null && list(before.data['byScope']).length === 0;
  const found = await call('table_query', {
    table: 'sys_update_set',
    query: 'nameSTARTSWITH[switchboard-verify]^application=global^ORDERBYDESCsys_created_on',
    fields: ['sys_id', 'state'],
    limit: 5,
  });
  const usable = list(found.data['records']).find((r) =>
    ['in progress', 'complete'].includes(raw(r['state'])),
  );
  if (usable === undefined) {
    out('update set', 'no reusable [switchboard-verify] update set; stopping');
    return false;
  }
  created.set = raw(usable['sys_id']);
  created.setWasComplete = raw(usable['state']) === 'complete';
  save();
  if (created.setWasComplete) {
    const reopen = await call('table_update', {
      table: 'sys_update_set',
      sysId: created.set,
      fields: { state: 'in progress' },
    });
    if (!reopen.ok) return false;
  }
  out('update set', { reused: true, wasComplete: created.setWasComplete });
  const cur = await call('update_set_set_current', { id: created.set });
  return cur.ok;
}

async function build(): Promise<string | undefined> {
  const insert = {
    stepConfig: 'Record Insert',
    inputs: {
      table: 'incident',
      field_values: { short_description: `${MARK} ATF insert` },
      enforce_security: false,
    },
    description: `${MARK} insert`,
  };
  // Passing test: insert, then find the record by a static condition.
  const pass = await call('atf_test_create', {
    name: `${MARK} pass`,
    description: `${MARK} created by scripts/pdi-atf-run.ts; safe to delete`,
    active: true,
    steps: [
      insert,
      {
        stepConfig: 'Record Query',
        inputs: {
          table: 'incident',
          field_values: `short_description=${MARK} ATF insert`,
          enforce_security: false,
        },
        description: `${MARK} query inserted`,
      },
    ],
    updateSetId: created.set,
  });
  const passId = str(pass.data['sysId']);
  if (!SYS_ID.test(passId)) return undefined;
  created.tests.push(passId);
  save();
  out('pass test', { created: pass.ok, steps: list(pass.data['steps']).length });

  // Step-output reference test: a Record Validation of the inserted record via
  // {{step['<insert>'].record_id}}. Before the step refresh (steps.ts refreshStep) ATF did not
  // substitute the reference at run time; with it, this test is expected to pass.
  const ref = await call('atf_test_create', {
    name: `${MARK} reference`,
    description: `${MARK} created by scripts/pdi-atf-run.ts; safe to delete`,
    active: true,
    steps: [insert],
    updateSetId: created.set,
  });
  const refId = str(ref.data['sysId']);
  if (!SYS_ID.test(refId)) return undefined;
  created.tests.push(refId);
  save();
  const insertStep = str(list(ref.data['steps'])[0]?.['sysId']);
  const validate = await call('atf_step_add', {
    testId: refId,
    stepConfig: 'Record Validation',
    inputs: {
      table: 'incident',
      record_id: `{{step['${insertStep}'].record_id}}`,
      field_values: `short_description=${MARK} ATF insert`,
      enforce_security: false,
    },
    description: `${MARK} validate inserted`,
  });
  const stored = obj(validate.data['inputs'])['record_id'];
  out('reference test', {
    created: ref.ok,
    validateStep: validate.ok,
    storedRecordId: str(stored).replace(insertStep, '<insert step sys_id>'),
  });

  const fail = await call('atf_test_create', {
    name: `${MARK} fail`,
    description: `${MARK} created by scripts/pdi-atf-run.ts; safe to delete`,
    active: true,
    steps: [
      {
        stepConfig: 'Record Query',
        inputs: {
          table: 'incident',
          field_values: `short_description=${MARK} no such record`,
          enforce_security: false,
        },
        description: `${MARK} query missing`,
      },
    ],
    updateSetId: created.set,
  });
  const failId = str(fail.data['sysId']);
  if (!SYS_ID.test(failId)) return undefined;
  created.tests.push(failId);
  save();
  const failInputs = obj(list(fail.data['steps'])[0]?.['inputs']);
  out('fail test', { created: fail.ok, assertType: failInputs['assert_type'] ?? null });

  const suite = await call('atf_suite_create', {
    name: `${MARK} suite`,
    description: `${MARK} created by scripts/pdi-atf-run.ts; safe to delete`,
    testIds: [passId, refId, failId],
  });
  const suiteId = str(suite.data['sysId']);
  if (!SYS_ID.test(suiteId)) return undefined;
  created.suites.push(suiteId);
  save();
  out('suite', { created: suite.ok, linked: list(suite.data['testsLinked']).length });
  return suiteId;
}

/**
 * `--catalog`: one UI test on the demo item "Standard Laptop": open it, validate that the
 * `acrobat` checkbox is off, tick it and fill the text variable, validate both, order it.
 * Variables are named (switchboard resolves them to IO:<sys_id>, SPEC 1.18). Values
 * use the stored `IO:<variable sys_id>` encoding, passed through by switchboard as is.
 */
async function buildCatalog(): Promise<string | undefined> {
  const item = await call('table_query', {
    table: 'sc_cat_item',
    query: `name=${CATALOG_ITEM}^active=true`,
    fields: ['sys_id'],
    limit: 2,
  });
  const itemId = raw(list(item.data['records'])[0]?.['sys_id']);
  const vars = await call('table_query', {
    table: 'item_option_new',
    query: `cat_item=${itemId}^active=true^nameINacrobat,Additional_software_requirements`,
    fields: ['sys_id', 'name'],
    limit: 5,
  });
  const idOf = (n: string) =>
    raw(list(vars.data['records']).find((r) => raw(r['name']) === n)?.['sys_id']);
  const box = idOf('acrobat');
  const textVar = idOf('Additional_software_requirements');
  out('catalog item', {
    found: SYS_ID.test(itemId),
    box: SYS_ID.test(box),
    text: SYS_ID.test(textVar),
  });
  if (![itemId, box, textVar].every((x) => SYS_ID.test(x))) return undefined;
  const note = `${MARK} ATF text`;

  const test = await call('atf_test_create', {
    name: `${MARK} catalog`,
    description: `${MARK} created by scripts/pdi-atf-run.ts --catalog; safe to delete`,
    active: true,
    steps: [
      { stepConfig: 'Open a Catalog Item', inputs: { catalog_item: itemId } },
      {
        stepConfig: '5a36c681c37e220076173b0ac3d3aecf', // Validate Variable Values (UI)
        inputs: { catalog_item: itemId, catalog_conditions: 'acrobat=false' },
      },
      {
        stepConfig: '323ca6e1c3b2220076173b0ac3d3aec1', // Set Variable Values (UI)
        inputs: {
          catalog_item: itemId,
          variable_values: { acrobat: true, Additional_software_requirements: note },
        },
      },
      {
        stepConfig: '5a36c681c37e220076173b0ac3d3aecf',
        inputs: {
          catalog_item: itemId,
          catalog_conditions: `acrobat=true^Additional_software_requirementsSTARTSWITH${note}`,
        },
      },
      { stepConfig: 'Order Catalog Item' },
    ],
    updateSetId: created.set,
  });
  const testId = str(test.data['sysId']);
  if (!SYS_ID.test(testId)) return undefined;
  created.tests.push(testId);
  save();
  const got = await call('atf_test_get', { id: testId });
  out('catalog test', {
    created: test.ok,
    incomplete: test.data['incompleteSteps'] ?? null,
    steps: list(got.data['steps']).map((st) => ({
      config: str(obj(st['stepConfig'])['name']),
      inputs: JSON.stringify(st['inputs'])
        .replace(/[0-9a-f]{32}/g, '<id>')
        .slice(0, 160),
    })),
  });
  const suite = await call('atf_suite_create', {
    name: `${MARK} suite`,
    description: `${MARK} created by scripts/pdi-atf-run.ts --catalog; safe to delete`,
    testIds: [testId],
  });
  const suiteId = str(suite.data['sysId']);
  if (!SYS_ID.test(suiteId)) return undefined;
  created.suites.push(suiteId);
  save();
  return suiteId;
}

async function runAndRead(suiteId: string): Promise<void> {
  const env = await call('atf_environment_check');
  out(
    'atf_environment_check',
    list(env.data['checks']).map((c) => `${str(c['name'])}=${str(c['status'])}`),
  );
  const ritms = async () =>
    (
      await call('table_aggregate', {
        table: 'sc_req_item',
        query: `cat_item.name=${CATALOG_ITEM}`,
        count: true,
      })
    ).data['stats'];
  const ritmsBefore = CATALOG ? await ritms() : null;
  if (CATALOG) {
    const runner = list(env.data['checks']).find(
      (c) => str(c['name']) === 'client test runner (UI steps)',
    );
    if (str(runner?.['status']) !== 'pass') {
      // SPEC 1.19: atf_suite_run must refuse this suite (UI steps, no usable runner).
      const refused = await call('atf_suite_run', { suiteName: `${MARK} suite` });
      out('atf_suite_run without a runner', {
        code: refused.code ?? 'started',
        runnerUrl: str(refused.data['runnerUrl']).replace(/^https:\/\/[^/]+/, '<instance>'),
        onlineRunners: refused.data['onlineRunners'] ?? null,
      });
      return;
    }
    out('runner', str(runner?.['detail']));
  }

  const run = await call('atf_suite_run', { suiteName: `${MARK} suite` });
  out('atf_suite_run', {
    ok: run.ok,
    status: run.data['status'] ?? null,
    statusLabel: run.data['statusLabel'] ?? null,
    sameSuite: run.data['suiteId'] === suiteId,
  });
  const progressId = str(run.data['progressId']);
  if (!SYS_ID.test(progressId)) return;

  let status: Outcome | undefined;
  for (let i = 0; i < MAX_POLLS; i++) {
    await sleep(POLL_MS);
    status = await call('atf_run_status', { progressId });
    out('atf_run_status', {
      poll: i + 1,
      status: status.data['status'] ?? null,
      percent: status.data['percentComplete'] ?? null,
      message: str(status.data['statusMessage']).slice(0, 120),
      done: status.data['done'] ?? null,
      resultId: SYS_ID.test(str(status.data['resultId'])),
    });
    if (!status.ok || status.data['done'] === true) break;
  }
  const cicd = await call('cicd_progress_get', { progressId });
  out('cicd_progress_get (same progress)', {
    ok: cicd.ok,
    status: cicd.data['status'] ?? null,
    done: cicd.data['done'] ?? null,
    links: Object.keys(obj(cicd.data['links'])),
  });
  const resultId = str(status?.data['resultId']);
  if (!SYS_ID.test(resultId)) return;
  created.suiteResults.push(resultId);
  save();

  const asRow = await call('table_get', {
    table: 'sys_atf_test_suite_result',
    sysId: resultId,
    fields: ['sys_id', 'test_suite', 'status'],
  });
  out('resultId is a sys_atf_test_suite_result sys_id', {
    found: asRow.ok,
    sameSuite: raw(obj(asRow.data['record'])['test_suite']) === suiteId,
    status: raw(obj(asRow.data['record'])['status']),
  });

  const failed = await call('atf_run_results', { resultId, includeSteps: true });
  const shapeTests = (o: Outcome) =>
    list(o.data['tests']).map((t) => ({
      name: str(t['testName']),
      status: str(t['status']),
      firstFailingStep: SYS_ID.test(str(t['firstFailingStepResultId'])),
      output: str(t['output']).slice(0, 160),
      steps: list(t['steps']).map((s) => ({
        order: s['order'],
        status: s['status'],
        config: s['stepConfig'],
        summary: str(s['summary']).slice(0, 160),
      })),
    }));
  out('atf_run_results (failed only, with steps)', {
    ok: failed.ok,
    suite: failed.data['suite'] ?? null,
    tests: shapeTests(failed),
  });
  const all = await call('atf_run_results', { resultId, includeSteps: true, failedOnly: false });
  out('atf_run_results (all, with steps)', { ok: all.ok, tests: shapeTests(all) });
  if (CATALOG) out('requested items for the item, before / after', [ritmsBefore, await ritms()]);
  const unknown = await call('atf_run_results', { resultId: '0'.repeat(32) });
  out('atf_run_results unknown id', unknown.code ?? 'no error');
}

// ---------------------------------------------------------------------------
// Clean-up: only records this run made, re-checked by name.

async function deleteResults(): Promise<void> {
  if (created.tests.length === 0) return;
  const results = await call('table_query', {
    table: 'sys_atf_test_result',
    query: `testIN${created.tests.join(',')}`,
    fields: ['sys_id', 'parent'],
    limit: 20,
  });
  const testResults = list(results.data['records']).map((r) => raw(r['sys_id']));
  const suiteResults = new Set(created.suiteResults);
  for (const r of list(results.data['records'])) {
    const p = raw(r['parent']);
    if (SYS_ID.test(p)) suiteResults.add(p);
  }
  if (testResults.length > 0) {
    const items = await call('table_query', {
      table: 'sys_atf_test_result_item',
      query: `test_resultIN${testResults.join(',')}`,
      fields: ['sys_id'],
      limit: 200,
    });
    let n = 0;
    for (const it of list(items.data['records'])) {
      const d = await confirmed('table_delete', {
        table: 'sys_atf_test_result_item',
        sysId: raw(it['sys_id']),
      });
      if (d.ok) n++;
    }
    out('deleted result items', n);
  }
  for (const id of testResults) {
    await confirmed('table_delete', { table: 'sys_atf_test_result', sysId: id });
  }
  out('deleted test results', testResults.length);
  for (const id of suiteResults) {
    const s = await call('table_get', {
      table: 'sys_atf_test_suite_result',
      sysId: id,
      fields: ['test_suite'],
    });
    if (!created.suites.includes(raw(obj(s.data['record'])['test_suite']))) continue;
    await confirmed('table_delete', { table: 'sys_atf_test_suite_result', sysId: id });
  }
  out('deleted suite results', suiteResults.size);
}

async function cleanup(): Promise<void> {
  if (CLEANUP_ONLY) {
    if (!existsSync(STATE_FILE)) {
      out('cleanup', 'no state file');
      return;
    }
    created = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Created;
    if (created.set !== undefined) await call('update_set_set_current', { id: created.set });
  }
  await deleteResults();
  for (const suiteId of created.suites) {
    const s = await call('table_get', {
      table: 'sys_atf_test_suite',
      sysId: suiteId,
      fields: ['name'],
    });
    if (!raw(obj(s.data['record'])['name']).startsWith(MARK)) continue;
    for (const testId of created.tests) {
      await confirmed('atf_suite_remove_test', { suiteId, testId });
    }
    const d = await confirmed('table_delete', { table: 'sys_atf_test_suite', sysId: suiteId });
    out('delete suite', d.ok);
  }
  for (const testId of created.tests) {
    const t = await call('table_get', { table: 'sys_atf_test', sysId: testId, fields: ['name'] });
    if (!raw(obj(t.data['record'])['name']).startsWith(MARK)) continue;
    const got = await call('atf_test_get', { id: testId });
    const stepIds = list(got.data['steps']).map((s) => str(s['sysId']));
    for (const stepId of stepIds) await confirmed('atf_step_remove', { stepId });
    const d = await confirmed('table_delete', { table: 'sys_atf_test', sysId: testId });
    out('delete test', d.ok);
    if (stepIds.length > 0) {
      // Step-output references have sys_element_mapping rows; see whether they go with the step.
      const maps = await call('table_query', {
        table: 'sys_element_mapping',
        query: `idIN${stepIds.join(',')}`,
        fields: ['sys_id'],
        limit: 50,
      });
      const left = list(maps.data['records']);
      for (const m of left) {
        await confirmed('table_delete', { table: 'sys_element_mapping', sysId: raw(m['sys_id']) });
      }
      out('mapping rows left after the step deletes (now deleted)', left.length);
    }
  }
  if (created.set !== undefined && created.set !== '') {
    const c = await call('update_set_complete', { id: created.set });
    out('complete test update set', { ok: c.ok });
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
  const count = async (table: string, query: string) =>
    (await call('table_query', { table, query, fields: ['sys_id'], limit: 5 })).data['count'];
  out('leftovers', {
    tests: await count('sys_atf_test', `nameSTARTSWITH${MARK}`),
    suites: await count('sys_atf_test_suite', `nameSTARTSWITH${MARK}`),
    testResults:
      created.tests.length === 0
        ? 0
        : await count('sys_atf_test_result', `testIN${created.tests.join(',')}`),
    incidents: await count('incident', `short_descriptionSTARTSWITH${MARK}`),
  });
  if (existsSync(STATE_FILE)) rmSync(STATE_FILE);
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
    { name: 'pdi-atf-run', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('atf tools', names.filter((n) => n.startsWith('atf_')).length);
  try {
    if (!CLEANUP_ONLY && (await prepareUpdateSet())) {
      const suiteId = CATALOG ? await buildCatalog() : await build();
      if (suiteId !== undefined && !KEEP) await runAndRead(suiteId);
    }
  } finally {
    try {
      if (KEEP && !CLEANUP_ONLY) out('kept (run --cleanup-only afterwards)', created);
      else await cleanup();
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
      `pdi-atf-run stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
