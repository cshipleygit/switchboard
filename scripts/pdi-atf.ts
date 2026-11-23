/**
 * PDI check for M20 (SPEC §11.1–11.3, §11.5, §11.6): the ATF authoring tools, called through
 * the real `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:atf                 # reads only
 *   npm run build && npm run pdi:atf -- --writes     # plus the write check
 *   npm run build && npm run pdi:atf -- --writes --keep    # leave the records for the owner
 *   npm run build && npm run pdi:atf -- --cleanup-only     # delete what --keep left
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, names of the test
 * records, codes and flags; stored values only of the test records.
 *
 * Reads: environment check, step types, a demo test with its steps, a demo suite.
 * With `--writes`: reuses (or creates) the `[switchboard-verify]` update set and makes it
 * current; then, if the ATF step value ACLs are missing, checks the fallback (a create with
 * inputs is refused with ATF_INPUTS_FORBIDDEN and leaves no step behind; a default-only step
 * works). With the ACLs: creates an inactive `[switchboard-verify] M20 test` with Impersonate →
 * Record Insert steps, adds a Record Query step that uses the insert's record_id, updates one
 * input, reorders and restores, reads it back, builds a `[switchboard-verify] M20 suite` with
 * the test linked (and linked again: already linked). Clean-up deletes exactly the records it
 * made (by sys_id, re-checked by name), completes the update set again and removes the
 * preference rows it added. No test is run (that is M21).
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M20';
const CLEANUP_ONLY = process.argv.includes('--cleanup-only');
const KEEP = process.argv.includes('--keep');
const ORDERING = process.argv.includes('--ordering');
const WRITES = process.argv.includes('--writes') || CLEANUP_ONLY || ORDERING;
const STATE_FILE = 'build/pdi-atf.state.json';
const SYS_ID = /^[0-9a-f]{32}$/;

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
const landed = (o: Outcome) => ({ ok: o.ok, updateSetCheck: o.data['updateSetCheck'] ?? null });

// ---------------------------------------------------------------------------
// Reads

let aclsPresent = false;

async function readChecks(): Promise<void> {
  const envCheck = await call('atf_environment_check');
  const checks = list(envCheck.data['checks']);
  out(
    'atf_environment_check',
    checks.map((c) => `${str(c['name'])}: ${str(c['status'])} (${str(c['detail'])})`),
  );
  aclsPresent =
    checks.find((c) => str(c['name']).startsWith('ATF step value ACLs'))?.['status'] === 'pass';

  const configs = await call('atf_step_config_list', {
    text: 'Record',
    environment: 'Server - Independent',
  });
  out('atf_step_config_list', {
    ok: configs.ok,
    count: configs.data['count'],
    names: list(configs.data['records']).map((r) => raw(r['name'])),
  });
  const ri = await call('atf_step_config_get', { id: 'Record Insert' });
  out('atf_step_config_get Record Insert', {
    ok: ri.ok,
    inputs: list(ri.data['inputs']).map(
      (i) =>
        `${str(i['name'])}:${str(i['type'])}${i['mandatory'] === true ? '!' : ''}${
          Array.isArray(i['choices']) ? `[${(i['choices'] as unknown[]).length} choices]` : ''
        }${typeof i['dependsOn'] === 'string' ? `<-${i['dependsOn']}` : ''}`,
    ),
  });
  const script = await call('atf_step_config_get', { id: 'Run Server Side Script' });
  out('atf_step_config_get Run Server Side Script', {
    ok: script.ok,
    runsScript: script.data['runsScript'],
  });

  const tests = await call('atf_test_list', {
    text: 'Incident',
    limit: 3,
    fields: ['sys_id', 'name'],
  });
  out('atf_test_list', { ok: tests.ok, count: tests.data['count'] });
  const demoId = raw(list(tests.data['records'])[0]?.['sys_id']);
  if (demoId !== '') {
    const t = await call('atf_test_get', { id: demoId });
    const steps = list(t.data['steps']);
    out('atf_test_get (demo test)', {
      ok: t.ok,
      steps: steps.length,
      configs: steps.map((s) => str(obj(s['stepConfig'])['name'])).slice(0, 8),
      inputKinds: steps.slice(0, 8).map((s) =>
        Object.entries(obj(s['inputs']))
          .map(([k, v]) => `${k}:${v === null ? 'null' : typeof v}`)
          .join(','),
      ),
    });
  }
  const suites = await call('atf_suite_list', { limit: 3, fields: ['sys_id', 'name'] });
  out('atf_suite_list', { ok: suites.ok, count: suites.data['count'] });
  const suiteId = raw(list(suites.data['records'])[0]?.['sys_id']);
  if (suiteId !== '') {
    const s = await call('atf_suite_get', { id: suiteId });
    out('atf_suite_get (demo suite)', {
      ok: s.ok,
      tests: s.data['testCount'],
      children: list(s.data['childSuites']).length,
    });
  }
  out('atf_test_get unknown', {
    code: (await call('atf_test_get', { id: `${MARK} no such test` })).code,
  });
}

// ---------------------------------------------------------------------------
// Writes

interface Created {
  set?: string;
  setWasComplete?: boolean;
  noPrefsBefore?: boolean;
  tests: string[];
  suites: string[];
}
let created: Created = { tests: [], suites: [] };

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
    const stamp = new Date()
      .toISOString()
      .replace(/[^0-9]/g, '')
      .slice(0, 14);
    const c = await call('update_set_create', {
      name: `${MARK} ${stamp}`,
      description: `${MARK} created by scripts/pdi-atf.ts; safe to delete`,
    });
    created.set = str(obj(c.data['updateSet'])['sysId']);
    out('update set', { reused: false, ok: c.ok });
  } else {
    created.set = raw(usable['sys_id']);
    created.setWasComplete = raw(usable['state']) === 'complete';
    if (created.setWasComplete) {
      const reopen = await call('table_update', {
        table: 'sys_update_set',
        sysId: created.set,
        fields: { state: 'in progress' },
      });
      if (!reopen.ok) return false;
    }
    out('update set', { reused: true, wasComplete: created.setWasComplete });
  }
  const cur = await call('update_set_set_current', { id: created.set });
  return cur.ok && SYS_ID.test(created.set ?? '');
}

/**
 * `--ordering`: how step order behaves on the platform. Three default-only steps, one added at
 * position 1, then the step at position 2 removed; prints the orders after each change.
 */
async function orderingChecks(): Promise<void> {
  if (!(await prepareUpdateSet())) return;
  const create = await call('atf_test_create', {
    name: `${MARK} ordering`,
    active: false,
    steps: [1, 2, 3].map(() => ({ stepConfig: 'Run Server Side Script' })),
    updateSetId: created.set,
  });
  const testId = str(create.data['sysId']);
  if (!SYS_ID.test(testId)) return;
  created.tests.push(testId);
  const label = new Map(
    list(create.data['steps']).map((s, i) => [str(s['sysId']), 'ABC'[i] ?? '?']),
  );
  const orders = async (what: string) => {
    const r = await call('table_query', {
      table: 'sys_atf_step',
      query: `test=${testId}^ORDERBYorder`,
      fields: ['sys_id', 'order'],
      limit: 20,
    });
    out(
      `orders ${what}`,
      list(r.data['records']).map(
        (s) => `${label.get(raw(s['sys_id'])) ?? '?'}=${raw(s['order'])}`,
      ),
    );
    return list(r.data['records']);
  };
  await orders('after create');
  const add = await call('atf_step_add', {
    testId,
    stepConfig: 'Run Server Side Script',
    order: 1,
  });
  label.set(str(add.data['stepId']), 'D');
  out('atf_step_add at 1', {
    ok: add.ok,
    order: add.data['order'],
    moved: add.data['stepsMoved'] ?? 0,
  });
  const rows = await orders('after add at 1');
  const second = raw(rows[1]?.['sys_id']);
  const rm = await confirmed('atf_step_remove', { stepId: second });
  out('atf_step_remove (position 2)', {
    ok: rm.ok,
    renumbered: rm.data['stepsRenumbered'] ?? null,
  });
  await orders('after remove');
}

async function writeChecks(): Promise<void> {
  if (!(await prepareUpdateSet())) return;
  const me = await call('table_query', {
    table: 'sys_user',
    query: 'sys_id=javascript:gs.getUserID()',
    fields: ['sys_id'],
    limit: 1,
  });
  const meId = raw(list(me.data['records'])[0]?.['sys_id']);

  const steps = [
    { stepConfig: 'Impersonate', inputs: { user: meId }, description: `${MARK} impersonate` },
    {
      stepConfig: 'Record Insert',
      inputs: {
        table: 'incident',
        field_values: { short_description: `${MARK} ATF insert`, impact: 3 },
        enforce_security: false,
      },
      description: `${MARK} insert`,
    },
  ];

  if (!aclsPresent) {
    // Fallback check: refused values, nothing left behind; a default-only step works.
    const refused = await call('atf_test_create', {
      name: `${MARK} test`,
      active: false,
      steps,
      updateSetId: created.set,
    });
    const testId = str(refused.data['testId']);
    if (SYS_ID.test(testId)) created.tests.push(testId);
    out('fallback: create with inputs', {
      code: refused.code ?? 'OK?',
      stepDeleted: refused.data['stepDeleted'] ?? null,
      testCreated: refused.data['testCreated'] ?? null,
    });
    if (SYS_ID.test(testId)) {
      const add = await call('atf_step_add', { testId, stepConfig: 'Run Server Side Script' });
      out('fallback: default-only step', { ok: add.ok, code: add.code ?? null });
      const got = await call('atf_test_get', { id: testId });
      out('fallback: steps left', list(got.data['steps']).length);
    }
    return;
  }

  const create = await call('atf_test_create', {
    name: `${MARK} test`,
    description: `${MARK} created by scripts/pdi-atf.ts; safe to delete`,
    active: false,
    steps,
    updateSetId: created.set,
  });
  const testId = str(create.data['sysId']);
  if (!SYS_ID.test(testId)) return;
  created.tests.push(testId);
  out('atf_test_create', { ...landed(create), steps: list(create.data['steps']).length });
  const insertStep = str(list(create.data['steps'])[1]?.['sysId']);

  const add = await call('atf_step_add', {
    testId,
    stepConfig: 'Record Query',
    inputs: {
      table: 'incident',
      field_values: `sys_id={{step['${insertStep}'].record_id}}^active=true`,
    },
    description: `${MARK} query`,
  });
  out('atf_step_add (query with step reference)', {
    ...landed(add),
    order: add.data['order'],
    fieldValues: obj(add.data['inputs'])['field_values'] ?? null,
  });
  const queryStep = str(add.data['stepId']);

  const upd = await call('atf_step_update', {
    stepId: insertStep,
    inputs: { enforce_security: true, field_values: { short_description: `${MARK} ATF insert 2` } },
  });
  out('atf_step_update', { ...landed(upd), written: upd.data['inputsWritten'] ?? null });

  const impersonate = str(list(create.data['steps'])[0]?.['sysId']);
  const swap = await call('atf_step_reorder', {
    testId,
    stepIds: [insertStep, impersonate, queryStep],
  });
  const back = await call('atf_step_reorder', {
    testId,
    stepIds: [impersonate, insertStep, queryStep],
  });
  out('atf_step_reorder (swap, restore)', [swap.data['stepsChanged'], back.data['stepsChanged']]);

  const tu = await call('atf_test_update', { id: testId, fields: { fail_on_server_error: true } });
  out('atf_test_update', landed(tu));

  const got = await call('atf_test_get', { id: testId });
  out(
    'atf_test_get (test record)',
    list(got.data['steps']).map((s) => ({
      order: s['order'],
      config: str(obj(s['stepConfig'])['name']),
      inputs: obj(s['inputs']),
    })),
  );

  const suite = await call('atf_suite_create', {
    name: `${MARK} suite`,
    description: `${MARK} created by scripts/pdi-atf.ts; safe to delete`,
    testIds: [testId],
  });
  const suiteId = str(suite.data['sysId']);
  if (SYS_ID.test(suiteId)) created.suites.push(suiteId);
  out('atf_suite_create', { ...landed(suite), linked: list(suite.data['testsLinked']).length });
  const again = await call('atf_suite_add_tests', { suiteId, testIds: [testId] });
  out('atf_suite_add_tests (again)', {
    ok: again.ok,
    added: list(again.data['added']).length,
    alreadyLinked: list(again.data['alreadyLinked']).length,
  });
  const sg = await call('atf_suite_get', { id: suiteId });
  out('atf_suite_get', { ok: sg.ok, tests: sg.data['testCount'] });

  const xml = await call('table_query', {
    table: 'sys_update_xml',
    query: `update_set=${created.set ?? ''}^sys_created_on>=javascript:gs.minutesAgoStart(30)`,
    fields: ['name'],
    limit: 200,
  });
  const byTable = new Map<string, number>();
  for (const r of list(xml.data['records'])) {
    const t = raw(r['name']).replace(/_[0-9a-f]{32}$/, '');
    byTable.set(t, (byTable.get(t) ?? 0) + 1);
  }
  out('sys_update_xml rows in the test set (last 30 min)', Object.fromEntries(byTable));
}

// ---------------------------------------------------------------------------
// Clean-up: only records this run made, re-checked by name.

async function cleanup(): Promise<void> {
  if (CLEANUP_ONLY) {
    if (!existsSync(STATE_FILE)) {
      out('cleanup', 'no state file');
      return;
    }
    created = JSON.parse(readFileSync(STATE_FILE, 'utf8')) as Created;
  }
  for (const suiteId of created.suites) {
    const s = await call('table_get', {
      table: 'sys_atf_test_suite',
      sysId: suiteId,
      fields: ['name'],
    });
    if (!raw(obj(s.data['record'])['name']).startsWith(MARK)) continue;
    for (const testId of created.tests) {
      const r = await confirmed('atf_suite_remove_test', { suiteId, testId });
      out('atf_suite_remove_test', { ok: r.ok, removed: r.data['removed'] ?? null });
    }
    const d = await confirmed('table_delete', { table: 'sys_atf_test_suite', sysId: suiteId });
    out('delete suite', d.ok);
  }
  for (const testId of created.tests) {
    const t = await call('table_get', { table: 'sys_atf_test', sysId: testId, fields: ['name'] });
    if (!raw(obj(t.data['record'])['name']).startsWith(MARK)) continue;
    const got = await call('atf_test_get', { id: testId });
    const stepIds = list(got.data['steps']).map((s) => str(s['sysId']));
    for (const stepId of stepIds) {
      const r = await confirmed('atf_step_remove', { stepId });
      out('atf_step_remove', {
        ok: r.ok,
        renumbered: r.data['stepsRenumbered'] ?? null,
        valuesLeft: r.data['valuesLeft'] ?? 0,
      });
    }
    const d = await confirmed('table_delete', { table: 'sys_atf_test', sysId: testId });
    out('delete test', d.ok);
    if (stepIds.length > 0) {
      const left = await call('table_query', {
        table: 'sys_variable_value',
        query: `document=sys_atf_step^document_keyIN${stepIds.join(',')}`,
        fields: ['sys_id'],
        limit: 50,
      });
      out('value rows left', left.data['count']);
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
  const leftTests = await call('table_query', {
    table: 'sys_atf_test',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
    limit: 5,
  });
  const leftSuites = await call('table_query', {
    table: 'sys_atf_test_suite',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
    limit: 5,
  });
  out('leftovers', { tests: leftTests.data['count'], suites: leftSuites.data['count'] });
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
      SWITCHBOARD_TIERS: WRITES ? 'write,atf,elevated' : '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-atf', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out('atf tools', names.filter((n) => n.startsWith('atf_')).length);
  try {
    if (!CLEANUP_ONLY) {
      await readChecks();
      if (ORDERING) await orderingChecks();
      else if (WRITES) await writeChecks();
    }
  } finally {
    try {
      if (KEEP && !CLEANUP_ONLY) {
        writeFileSync(STATE_FILE, JSON.stringify(created));
        out('kept for the owner (run --cleanup-only afterwards)', {
          tests: created.tests,
          state: STATE_FILE,
        });
      } else if (WRITES) await cleanup();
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
    process.stderr.write(`pdi-atf stopped: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
