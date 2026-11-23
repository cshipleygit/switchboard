/**
 * M20 write experiment (SPEC §11.2 item 4): do ATF step input values written through the step's
 * `inputs` glide_var in a Table API body (`"inputs.table": "incident"`) end up in
 * `sys_variable_value` the same way the UI stores them, compared with writing the
 * `sys_variable_value` rows directly? Also checks the boolean encoding of each path and where
 * the changes are recorded in the update set.
 *
 *   npm run pdi:atf:glidevar
 *
 * Host-locked to the owner PDI. Writes: reuses the leftover `[switchboard-verify]` update set
 * (reopened if complete, completed again afterwards), makes it current, creates one inactive
 * `[switchboard-verify] M20 glidevar` test with two Record Insert steps, then deletes exactly
 * the records it created (by sys_id, re-checked) and the preference rows it added. Prints
 * element names, stored values of the test records only, counts and flags.
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';
import { applyUpdateSetPlan, planUpdateSet, verifyLanding } from '../src/sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const MARK = '[switchboard-verify] M20 glidevar';
const log = createLogger({ level: 'info' });

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const shape = (v: string, n = 100): string => v.replace(/[0-9a-f]{32}/g, '<id>').slice(0, n);

async function main(): Promise<number> {
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    log.error('host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent');
    return 2;
  }
  if (instance.auth.mode === 'oauth_user') return 2;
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
  const client = new SnClient({
    alias: 'pdi',
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });
  const o = client.origin;
  const list = (table: string, query: string, fields: string[], limit = 200) =>
    listRecords(client, table, { query, fields, limit });
  const post = async (table: string, body: Record<string, unknown>): Promise<string> => {
    const r = await client.request<{ result?: Record<string, unknown> }>(
      'POST',
      tableUrl(o, table, { sysparm_fields: 'sys_id' }),
      { body: { json: body } },
    );
    const id = s(r.body.result?.['sys_id']);
    if (!/^[0-9a-f]{32}$/.test(id)) throw new Error(`POST ${table}: no sys_id`);
    return id;
  };
  const patch = async (table: string, id: string, body: Record<string, unknown>) =>
    client.request('PATCH', tableRecordUrl(o, table, id, { sysparm_fields: 'sys_id' }), {
      kind: 'record',
      body: { json: body },
    });
  const del = async (table: string, id: string) =>
    client.request('DELETE', tableRecordUrl(o, table, id), { kind: 'record' });

  const PREF_Q =
    'user=javascript:gs.getUserID()^name=sys_update_set^ORnameSTARTSWITHupdateSetForScope';
  const prefsBefore = new Set(
    (await list('sys_user_preference', PREF_Q, ['sys_id'], 20)).records.map((r) => s(r['sys_id'])),
  );

  // Update set: the leftover test set.
  const sets = await list(
    'sys_update_set',
    'nameSTARTSWITH[switchboard-verify]^application=global^ORDERBYDESCsys_created_on',
    ['sys_id', 'state'],
    5,
  );
  const set = sets.records.find((r) => ['in progress', 'complete'].includes(s(r['state'])));
  if (set === undefined) {
    out('no leftover [switchboard-verify] update set', 'stopping');
    return 1;
  }
  const setId = s(set['sys_id']);
  const wasComplete = s(set['state']) === 'complete';
  if (wasComplete) await patch('sys_update_set', setId, { state: 'in progress' });
  out('update set', { reused: true, wasComplete });

  const created: { test?: string; a?: string; b?: string; values: string[] } = { values: [] };
  try {
    const plan = await planUpdateSet(client, { requireNonDefault: true, updateSetId: setId });
    await applyUpdateSetPlan(client, plan);

    const cfg = await list('sys_atf_step_config', 'name=Record Insert', ['sys_id'], 2);
    const cfgId = s(cfg.records[0]?.['sys_id']);
    const vars = await list(
      'atf_input_variable',
      `model=${cfgId}`,
      ['sys_id', 'element', 'order'],
      20,
    );
    const varOf = new Map(vars.records.map((r) => [s(r['element']), r]));

    created.test = await post('sys_atf_test', { name: MARK, active: false, description: MARK });
    out('test landing', await verifyLanding(client, 'sys_atf_test', created.test, plan));

    const fv = `short_description=${MARK}^EQ`;
    // A: values in the step body through the glide_var.
    created.a = await post('sys_atf_step', {
      test: created.test,
      step_config: cfgId,
      order: 1,
      active: true,
      description: `${MARK} A`,
      'inputs.table': 'incident',
      'inputs.field_values': fv,
      'inputs.enforce_security': false,
    });
    // B: plain step, then sys_variable_value rows.
    created.b = await post('sys_atf_step', {
      test: created.test,
      step_config: cfgId,
      order: 2,
      active: true,
      description: `${MARK} B`,
    });
    const rowsOf = async (step: string) =>
      (
        await list(
          'sys_variable_value',
          `document=sys_atf_step^document_key=${step}^ORDERBYorder`,
          ['sys_id', 'variable.element', 'value', 'order'],
          50,
        )
      ).records.map((r) => `${s(r['variable.element'])}#${s(r['order'])}=${shape(s(r['value']))}`);
    out('A rows', await rowsOf(created.a));
    out('B rows right after insert (platform defaults?)', await rowsOf(created.b));
    // B: PATCH the rows the platform created (a direct POST is refused by an ACL, run 1).
    for (const [element, value] of [
      ['table', 'incident'],
      ['field_values', fv],
      ['enforce_security', '0'],
    ] as const) {
      const v = varOf.get(element);
      if (v === undefined) continue;
      const existing = await list(
        'sys_variable_value',
        `document=sys_atf_step^document_key=${created.b}^variable=${s(v['sys_id'])}`,
        ['sys_id'],
        2,
      );
      const rowId = s(existing.records[0]?.['sys_id']);
      if (rowId === '') {
        out(`B ${element}: no platform row`, 'skipped');
        continue;
      }
      try {
        await patch('sys_variable_value', rowId, { value });
        created.values.push(rowId);
        out(`B ${element}: PATCH`, 'ok');
      } catch (err) {
        out(`B ${element}: PATCH failed`, err instanceof SnError ? err.code : String(err));
      }
    }
    out('B rows', await rowsOf(created.b));
    const read = async (step: string) => {
      const r = await list(
        'sys_atf_step',
        `sys_id=${step}`,
        [
          'inputs.table',
          'inputs.field_values',
          'inputs.enforce_security',
          'inputs.assert_type',
          'table',
        ],
        1,
      );
      return Object.fromEntries(
        Object.entries(r.records[0] ?? {}).map(([k, v]) => [k, shape(JSON.stringify(v))]),
      );
    };
    out('A read through glide_var', await read(created.a));
    out('B read through glide_var', await read(created.b));

    // Patch A through the glide_var: one value, then a boolean back to true.
    await patch('sys_atf_step', created.a, {
      'inputs.table': 'problem',
      'inputs.enforce_security': true,
    });
    out('A rows after patch', await rowsOf(created.a));
    await patch('sys_atf_step', created.a, { 'inputs.enforce_security': 'false' });
    out('A rows after patch enforce_security="false"', await rowsOf(created.a));
    await patch('sys_atf_step', created.a, { 'inputs.field_values': '' });
    out('A rows after patch field_values=""', await rowsOf(created.a));
    // Other encodings of the glide_var field itself (run 3).
    for (const [label, body] of [
      ['inputs as an object', { inputs: { table: 'incident', enforce_security: 'false' } }],
      ['inputs as a JSON string', { inputs: JSON.stringify({ table: 'incident' }) }],
      ['inputs as an encoded string', { inputs: 'table=incident^enforce_security=false' }],
    ] as const) {
      try {
        await patch('sys_atf_step', created.a, body);
        out(`A rows after patch ${label}`, await rowsOf(created.a));
      } catch (err) {
        out(`A patch ${label} failed`, err instanceof SnError ? err.code : String(err));
      }
    }

    // Update-set landing.
    for (const [label, table, id] of [
      ['step A', 'sys_atf_step', created.a],
      ['step B', 'sys_atf_step', created.b],
      ['value row B[0]', 'sys_variable_value', created.values[0] ?? ''],
    ] as const) {
      if (id === '') continue;
      out(`${label} landing`, await verifyLanding(client, table, id, plan));
    }
    const xmls = await list(
      'sys_update_xml',
      `update_set=${setId}^sys_created_on>=javascript:gs.minutesAgoStart(15)`,
      ['name', 'action', 'payload'],
      50,
    );
    out(
      'update xml rows in the last 15 min',
      xmls.records.map((r) => ({
        name: shape(s(r['name']), 60),
        action: s(r['action']),
        payloadHasVariableValues: s(r['payload']).includes('sys_variable_value'),
        payloadHasMark: s(r['payload']).includes('switchboard-verify'),
        payloadHasProblem: s(r['payload']).includes('>problem<'),
      })),
    );
  } finally {
    // Clean up exactly what was created.
    for (const step of [created.a, created.b]) {
      if (step === undefined) continue;
      await del('sys_atf_step', step).catch((err: unknown) =>
        out('delete step failed', String(err)),
      );
    }
    const leftValues = [created.a, created.b].filter((x): x is string => x !== undefined);
    if (leftValues.length > 0) {
      const rows = await list(
        'sys_variable_value',
        `document=sys_atf_step^document_keyIN${leftValues.join(',')}`,
        ['sys_id', 'document_key'],
        50,
      );
      out('value rows left after step delete (cascade check)', rows.records.length);
      for (const r of rows.records) {
        if (leftValues.includes(s(r['document_key'])))
          await del('sys_variable_value', s(r['sys_id']));
      }
    }
    if (created.test !== undefined) await del('sys_atf_test', created.test);
    const tests = await list('sys_atf_test', `name=${MARK}`, ['sys_id'], 5);
    out('leftover tests', tests.records.length);
    await patch('sys_update_set', setId, { state: 'complete' });
    const prefs = await list('sys_user_preference', PREF_Q, ['sys_id'], 20);
    let removed = 0;
    for (const p of prefs.records) {
      const id = s(p['sys_id']);
      if (!prefsBefore.has(id)) {
        await del('sys_user_preference', id);
        removed++;
      }
    }
    out('preference rows removed', removed);
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('experiment failed', {
        code: err.code,
        message: err.message,
        httpStatus: err.httpStatus,
        snError: err.snError,
      });
    } else {
      log.error('experiment crashed', { err });
    }
    process.exitCode = 1;
  },
);
