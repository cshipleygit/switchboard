/** ATF authoring (SPEC §11.1–11.3, §11.5, §11.6; M20). Synthetic data only. */
import { afterEach, describe, expect, it } from 'vitest';
import { decodeValue } from '../../../../src/sn/atf-inputs.js';
import {
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';
import type { TableStore } from '../../../helpers/catalogadmin.js';
import {
  ATF_TABLES,
  CFG,
  OTHER_TEST,
  STEP1,
  STEP2,
  SUITE_ID,
  TEST_ID,
  USER_ID,
  atfStore,
  seedStep,
  storedValues,
  useAtfStore,
} from '../../../helpers/atf.js';

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(
  store: TableStore,
  options: WriteEnvOptions & { isDefault?: boolean; valueAcls?: boolean } = {},
): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...ATF_TABLES },
    tiers: ['atf'],
    profiles: ['developer'],
    ...options,
  });
  env.on(currentUpdateSet(options.isDefault === true));
  useAtfStore(env, store, options.valueAcls === undefined ? {} : { valueAcls: options.valueAcls });
  return env;
}

async function confirmed(e: WriteEnv, name: string, args: Record<string, unknown>) {
  const first = await e.call(name, args);
  expect(first.data['status']).toBe('confirmation_required');
  return e.call(name, { ...args, confirmToken: first.data['confirmToken'] });
}

/** Writes to sys_atf_step as [method, body] (the refresh of SPEC §11.2, M21 finding). */
const stepWrites = (e: WriteEnv) =>
  e
    .writes()
    .filter((w) => /^\/api\/now\/table\/sys_atf_step(\/|$)/.test(w.url.pathname))
    .map((w) => [w.method, JSON.parse(w.body.toString('utf8') || '{}') as Record<string, unknown>]);

const steps = (store: TableStore, testId = TEST_ID) =>
  store
    .rows('sys_atf_step')
    .filter((r) => r['test'] === testId)
    .sort((a, b) => Number(a['order']) - Number(b['order']));

describe('stored value decoding', () => {
  it('reads booleans, template values and conditions back', () => {
    expect(decodeValue('boolean', '1')).toBe(true);
    expect(decodeValue('boolean', '0')).toBe(false);
    expect(decodeValue('boolean', '')).toBeNull();
    expect(decodeValue('template_value', 'a=1^b=x=y^EQ')).toEqual({ a: '1', b: 'x=y' });
    expect(decodeValue('template_value', '')).toEqual({});
    expect(decodeValue('conditions', 'active=true^EQ')).toBe('active=true');
    expect(decodeValue('conditions', 'EQ')).toBe('');
    expect(decodeValue('string', 'x')).toBe('x');
  });
});

/** `last_checkin` as stored (UTC `YYYY-MM-DD HH:mm:ss`), `seconds` ago. */
const checkinAgo = (seconds: number): string =>
  new Date(Date.now() - seconds * 1000).toISOString().slice(0, 19).replace('T', ' ');

describe('atf_environment_check', () => {
  function envHandler(opts: { runner: string; acl: boolean; agents: number }) {
    return (req: { method: string; url: URL }) => {
      if (req.method !== 'GET') return undefined;
      const p = req.url.pathname;
      if (p === '/api/now/table/v_plugin') {
        return reply({
          result: [
            { id: 'com.glide.automated_testing_framework', active: 'active' },
            { id: 'com.glide.continuousdelivery', active: 'active' },
          ],
        });
      }
      if (p === '/api/now/table/sys_properties') {
        return reply({ result: [{ value: opts.runner }] });
      }
      if (p === '/api/now/table/sys_user_has_role') {
        return reply({ result: [{ 'role.name': 'atf_test_designer' }] });
      }
      if (p === '/api/now/table/sys_security_acl') {
        return reply({
          result: opts.acl
            ? [
                { 'operation.name': 'create', decision_type: 'allow' },
                { 'operation.name': 'write', decision_type: 'allow' },
              ]
            : [{ 'operation.name': 'write', decision_type: 'deny' }],
        });
      }
      if (p === '/api/now/table/sys_atf_agent') {
        return reply({
          result: Array.from({ length: opts.agents }, () => ({
            browser_name: 'chrome',
            browser_version: '130',
            os_name: 'Windows',
            is_cloud_runner: 'false',
            type: 'scheduled',
            last_checkin: checkinAgo(30),
          })),
        });
      }
      return undefined;
    };
  }

  it('passes plugins, property, roles and ACLs; flags the run role and runners', async () => {
    const e = await start(atfStore());
    e.on(envHandler({ runner: 'true', acl: true, agents: 0 }));
    const r = await e.call('atf_environment_check');
    expect(r.isError).toBe(false);
    const checks = r.data['checks'] as Array<Record<string, string>>;
    const status = Object.fromEntries(checks.map((c) => [c['name'], c['status']]));
    expect(status['property sn_atf.runner.enabled']).toBe('pass');
    expect(status['roles for authoring']).toBe('pass');
    expect(status['roles for running']).toBe('fail');
    expect(status['ATF step value ACLs (writing step inputs)']).toBe('pass');
    expect(status['client test runner (UI steps)']).toBe('warn');
    expect(r.data['overall']).toBe('fail');
    const queries = e.requests.map((q) => q.url.searchParams.get('sysparm_query') ?? '');
    expect(queries.some((q) => q.startsWith('user=javascript:gs.getUserID()'))).toBe(true);
  });

  it('warns when the step value ACLs are missing and fails a disabled runner property', async () => {
    const e = await start(atfStore());
    e.on(envHandler({ runner: 'false', acl: false, agents: 1 }));
    const r = await e.call('atf_environment_check');
    const checks = r.data['checks'] as Array<Record<string, string>>;
    const acl = checks.find((c) => c['name']?.startsWith('ATF step value ACLs'));
    expect(acl?.['status']).toBe('warn');
    expect(acl?.['detail']).toContain('create and write');
    const runner = checks.find((c) => c['name'] === 'client test runner (UI steps)');
    expect(runner).toMatchObject({
      status: 'pass',
      detail: '1 usable (scheduled chrome 130 on Windows); online: 1 scheduled',
    });
    expect(checks.find((c) => c['name'] === 'property sn_atf.runner.enabled')?.['status']).toBe(
      'fail',
    );
  });

  it('warns when only a manual runner is online (CI/CD runs need a scheduled one)', async () => {
    const e = await start(atfStore());
    e.on(envHandler({ runner: 'true', acl: true, agents: 0 }));
    e.on((req) =>
      req.method === 'GET' && req.url.pathname === '/api/now/table/sys_atf_agent'
        ? reply({
            result: [
              {
                type: 'manual',
                browser_name: 'chrome',
                is_cloud_runner: 'false',
                last_checkin: checkinAgo(10),
              },
              // Listed online, but its last check-in is 10 minutes old.
              { type: 'scheduled', is_cloud_runner: 'false', last_checkin: checkinAgo(600) },
            ],
          })
        : undefined,
    );
    const r = await e.call('atf_environment_check');
    const checks = r.data['checks'] as Array<Record<string, string>>;
    const runner = checks.find((c) => c['name'] === 'client test runner (UI steps)');
    expect(runner?.['status']).toBe('warn');
    expect(runner?.['detail']).toContain('none scheduled');
    expect(runner?.['detail']).toContain('1 not checked in for over 3 minutes');
    expect(runner?.['runnerUrl']).toMatch(
      /\/atf_test_runner\.do\?sysparm_scheduled_tests_only=true$/,
    );
  });

  it('reports unknown when a table cannot be read', async () => {
    const e = await start(atfStore());
    e.on((req) =>
      req.method === 'GET' && req.url.pathname !== '/api/now/table/sys_user_preference'
        ? reply({ error: { message: 'no' } }, 403)
        : undefined,
    );
    const r = await e.call('atf_environment_check');
    expect(r.isError).toBe(false);
    expect(r.data['overall']).toBe('unknown');
  });
});

describe('step configs', () => {
  it('lists step types with name, category and environment filters', async () => {
    const e = await start(atfStore());
    const r = await e.call('atf_step_config_list', {
      text: 'Record',
      category: 'Server',
      environment: 'Server - Independent',
    });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(2);
    const q = e.requests.at(-1)?.url.searchParams.get('sysparm_query') ?? '';
    expect(q).toContain('active=true^deprecated=false^ORdeprecatedISEMPTY');
    expect(q).toContain('nameLIKERecord^ORsys_nameLIKERecord');
  });

  it('gets a step type with inputs, dependencies and choices', async () => {
    const e = await start(atfStore());
    const r = await e.call('atf_step_config_get', { id: 'Record Insert' });
    expect(r.isError).toBe(false);
    expect(r.data['description']).toBe('Record Insert & more');
    expect(r.data['runsScript']).toBe(false);
    const inputs = r.data['inputs'] as Array<Record<string, unknown>>;
    expect(inputs.map((i) => i['name'])).toEqual([
      'assert_type',
      'enforce_security',
      'table',
      'field_values',
    ]);
    expect(inputs[0]?.['choices']).toHaveLength(2);
    expect(inputs[3]?.['dependsOn']).toBe('table');
  });

  it('returns NOT_FOUND for an unknown step type', async () => {
    const e = await start(atfStore());
    expect((await e.error('atf_step_config_get', { id: 'No such step' }))['code']).toBe(
      'NOT_FOUND',
    );
  });
});

describe('tests: list and get', () => {
  it('lists the tests of a suite', async () => {
    const store = atfStore({
      extra: {
        sys_atf_test_suite_test: [
          { sys_id: 'd'.repeat(32), test_suite: SUITE_ID, test: OTHER_TEST, order: '1' },
        ],
      },
    });
    const e = await start(store);
    const r = await e.call('atf_test_list', { suiteId: SUITE_ID });
    expect(r.data['count']).toBe(1);
    expect((r.data['records'] as Array<Record<string, unknown>>)[0]?.['name']).toBe('Other test');
    const empty = await e.call('atf_test_list', { suiteId: 'b'.repeat(32) });
    expect(empty.data['count']).toBe(0);
  });

  it('gets a test with ordered steps and decoded inputs', async () => {
    const store = atfStore();
    // The reference only in sys_element_mapping, as the platform keeps it on demo steps.
    seedStep(store, STEP2, TEST_ID, CFG.query, 2, { table: 'incident', field_values: '' });
    store.insert('sys_element_mapping', {
      table: `var__m_atf_input_variable_${CFG.query}`,
      field: 'field_values',
      id: STEP2,
      value: `sys_id={{step['${STEP1}'].record_id}}^EQ`,
    });
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, {
      table: 'incident',
      field_values: 'short_description=x^EQ',
      enforce_security: '0',
    });
    const e = await start(store);
    const r = await e.call('atf_test_get', { id: 'Synthetic test' });
    expect(r.isError).toBe(false);
    const s = r.data['steps'] as Array<Record<string, unknown>>;
    expect(s.map((x) => x['sysId'])).toEqual([STEP1, STEP2]);
    expect(s[0]?.['inputs']).toEqual({
      assert_type: 'record_successfully_inserted',
      enforce_security: false,
      table: 'incident',
      field_values: { short_description: 'x' },
    });
    expect((s[1]?.['inputs'] as Record<string, unknown>)['field_values']).toBe(
      `sys_id={{step['${STEP1}'].record_id}}`,
    );
    expect(s[0]?.['stepConfig']).toEqual({ sysId: CFG.insert, name: 'Record Insert' });
  });

  it('reports REFERENCE_AMBIGUOUS for a duplicated test name', async () => {
    const store = atfStore({
      extra: {
        sys_atf_test: [
          { sys_id: 'b'.repeat(32), name: 'Twin', active: 'true' },
          { sys_id: 'c'.repeat(32), name: 'Twin', active: 'true' },
        ],
      },
    });
    const e = await start(store);
    expect((await e.error('atf_test_get', { id: 'Twin' }))['code']).toBe('REFERENCE_AMBIGUOUS');
  });
});

describe('atf_test_create', () => {
  const twoSteps = [
    { stepConfig: 'Impersonate', inputs: { user: 'synthetic.tester' } },
    {
      stepConfig: 'Record Insert',
      inputs: {
        table: 'incident',
        field_values: { short_description: 'Made by a test', priority: 2, active: true },
        enforce_security: false,
      },
      description: 'insert',
    },
  ];

  it('creates a test with steps, writes encoded values and reports the landing', async () => {
    const store = atfStore();
    const e = await start(store);
    const r = await e.call('atf_test_create', { name: 'New test', steps: twoSteps });
    expect(r.isError).toBe(false);
    expect(r.data['updateSetCheck']).toBe('landed');
    const testId = r.data['sysId'] as string;
    const created = steps(store, testId);
    expect(created.map((s) => s['order'])).toEqual(['1', '2']);
    expect(storedValues(store, created[0]?.['sys_id'] as string)).toEqual({ user: USER_ID });
    expect(storedValues(store, created[1]?.['sys_id'] as string)).toEqual({
      assert_type: 'record_successfully_inserted',
      enforce_security: '0',
      table: 'incident',
      field_values: 'short_description=Made by a test^priority=2^active=true^EQ',
    });
    // Values go to the rows the platform created: PATCH, no POST on sys_variable_value.
    const valueWrites = e.writes().filter((w) => w.url.pathname.includes('sys_variable_value'));
    expect(valueWrites.every((w) => w.method === 'PATCH')).toBe(true);
    expect(valueWrites).toHaveLength(4);
  });

  it('validates every step before writing anything', async () => {
    const e = await start(atfStore());
    const err = await e.error('atf_test_create', {
      name: 'Bad',
      steps: [twoSteps[0], { stepConfig: 'Record Insert', inputs: { tabel: 'incident' } }],
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(String(err['message'])).toContain('steps[1]');
    expect(e.writes()).toHaveLength(0);
    const missing = await e.error('atf_test_create', {
      name: 'Bad',
      steps: [{ stepConfig: 'Record Insert', inputs: { table: 'incident' } }],
    });
    expect(missing['code']).toBe('VALIDATION_ERROR');
    expect(String(missing['message'])).toContain('field_values');
  });

  it('refuses ^ and javascript: inside template values', async () => {
    const e = await start(atfStore());
    for (const value of ['a^b', 'javascript:gs.getUserID()']) {
      const err = await e.error('atf_test_create', {
        name: 'Bad',
        steps: [
          {
            stepConfig: 'Record Insert',
            inputs: { table: 'incident', field_values: { x: value } },
          },
        ],
      });
      expect(err['code']).toBe('VALIDATION_ERROR');
    }
  });

  it('removes the new step and returns ATF_INPUTS_FORBIDDEN without the value ACLs', async () => {
    const store = atfStore();
    const e = await start(store, { valueAcls: false });
    const err = await e.error('atf_test_create', { name: 'New test', steps: twoSteps });
    expect(err['code']).toBe('ATF_INPUTS_FORBIDDEN');
    const data = err;
    expect(data['stepDeleted']).toBe(true);
    expect(data['testCreated']).toBe(true);
    expect(data['failedStep']).toBe(0);
    expect(String(err['hint'])).toContain('sys_variable_value');
    expect(steps(store, data['testId'] as string)).toHaveLength(0);
  });

  it('creates default-only steps without the value ACLs', async () => {
    const store = atfStore();
    const e = await start(store, { valueAcls: false, tiers: ['atf', 'elevated'] });
    const r = await e.call('atf_test_create', {
      name: 'Defaults',
      steps: [{ stepConfig: 'Run Server Side Script' }],
    });
    expect(r.isError).toBe(false);
    expect(steps(store, r.data['sysId'] as string)).toHaveLength(1);
    // No values to write: inserted active, no refresh.
    expect(stepWrites(e)).toEqual([['POST', expect.objectContaining({ active: true })]]);
  });

  it('needs the elevated tier for a script step', async () => {
    const e = await start(atfStore());
    const err = await e.error('atf_test_create', {
      name: 'Script',
      steps: [{ stepConfig: 'Run Server Side Script', inputs: { script: 'gs.info(1);' } }],
    });
    expect(err['code']).toBe('TIER_DISABLED');
    expect(e.writes()).toHaveLength(0);
  });

  it('is refused on the Default update set', async () => {
    const e = await start(atfStore(), { isDefault: true });
    expect((await e.error('atf_test_create', { name: 'x' }))['code']).toBe('DEFAULT_UPDATE_SET');
  });
});

describe('atf_test_update', () => {
  it('patches the named fields', async () => {
    const store = atfStore();
    const e = await start(store);
    const r = await e.call('atf_test_update', {
      id: TEST_ID,
      fields: { active: false, fail_on_server_error: true },
    });
    expect(r.isError).toBe(false);
    const row = store.rows('sys_atf_test').find((t) => t['sys_id'] === TEST_ID);
    expect(row?.['active']).toBe('false');
    expect(row?.['fail_on_server_error']).toBe('true');
  });

  it('needs at least one field', async () => {
    const e = await start(atfStore());
    expect((await e.error('atf_test_update', { id: TEST_ID, fields: {} }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('atf_step_add', () => {
  it('appends a step with a step-output reference', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, { table: 'incident' });
    const e = await start(store);
    const r = await e.call('atf_step_add', {
      testId: TEST_ID,
      stepConfig: CFG.query,
      inputs: { table: 'incident', field_values: `sys_id={{step['${STEP1}'].record_id}}` },
    });
    expect(r.isError).toBe(false);
    expect(r.data['order']).toBe(2);
    expect(storedValues(store, r.data['stepId'] as string)['field_values']).toBe(
      `sys_id={{step['${STEP1}'].record_id}}^EQ`,
    );
    // The reference also gets its sys_element_mapping row (that is what ATF resolves).
    expect(store.rows('sys_element_mapping')).toEqual([
      expect.objectContaining({
        table: `var__m_atf_input_variable_${CFG.query}`,
        field: 'field_values',
        id: r.data['stepId'],
        value: `sys_id={{step['${STEP1}'].record_id}}^EQ`,
      }),
    ]);
    // Inserted inactive, switched on after the values so the platform picks them up.
    expect(stepWrites(e)).toEqual([
      ['POST', expect.objectContaining({ active: false })],
      ['PATCH', { active: true }],
    ]);
    const idx = (method: string, path: RegExp) =>
      e.requests.findIndex((q) => q.method === method && path.test(q.url.pathname));
    expect(idx('PATCH', /^\/api\/now\/table\/sys_atf_step\//)).toBeGreaterThan(
      idx('PATCH', /^\/api\/now\/table\/sys_variable_value\//),
    );
    expect(steps(store).at(-1)?.['active']).toBe('true');
  });

  it('inserts at a position and moves later steps down', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.impersonate, 1, { user: USER_ID });
    seedStep(store, STEP2, TEST_ID, CFG.impersonate, 2, { user: USER_ID });
    const e = await start(store);
    const r = await e.call('atf_step_add', {
      testId: 'Synthetic test',
      stepConfig: 'Impersonate',
      inputs: { user: USER_ID },
      order: 1,
    });
    expect(r.isError).toBe(false);
    expect(r.data['stepsMoved']).toBe(2);
    expect(steps(store).map((s) => s['sys_id'])).toEqual([r.data['stepId'], STEP1, STEP2]);
  });

  it('refuses a reference to a step of another test', async () => {
    const e = await start(atfStore());
    const err = await e.error('atf_step_add', {
      testId: TEST_ID,
      stepConfig: 'Record Query',
      inputs: { table: 'incident', field_values: `sys_id={{step['${'9'.repeat(32)}'].record_id}}` },
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(String(err['message'])).toContain('not a step of this test');
  });

  it('refuses an unknown choice value', async () => {
    const e = await start(atfStore());
    const err = await e.error('atf_step_add', {
      testId: TEST_ID,
      stepConfig: 'Record Insert',
      inputs: { table: 'incident', field_values: { a: 'b' }, assert_type: 'maybe' },
    });
    expect(err['code']).toBe('CHOICE_UNKNOWN');
  });

  it('leaves the order alone and removes the step when values are refused', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.impersonate, 1, { user: USER_ID });
    const e = await start(store, { valueAcls: false });
    const err = await e.error('atf_step_add', {
      testId: TEST_ID,
      stepConfig: 'Impersonate',
      inputs: { user: USER_ID },
      order: 1,
    });
    expect(err['code']).toBe('ATF_INPUTS_FORBIDDEN');
    expect(steps(store).map((s) => [s['sys_id'], s['order']])).toEqual([[STEP1, '1']]);
  });
});

describe('atf_step_update', () => {
  it('writes only the named inputs and fields', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, {
      table: 'incident',
      field_values: 'a=b^EQ',
    });
    const e = await start(store);
    const r = await e.call('atf_step_update', {
      stepId: STEP1,
      inputs: { enforce_security: false },
      description: 'changed',
    });
    expect(r.isError).toBe(false);
    expect(r.data['inputsWritten']).toEqual(['enforce_security']);
    expect(storedValues(store, STEP1)['enforce_security']).toBe('0');
    expect(store.rows('sys_atf_step')[0]?.['description']).toBe('changed');
    // New values need a real update of the step: active off and back on, then the fields.
    expect(stepWrites(e)).toEqual([
      ['PATCH', { active: false }],
      ['PATCH', { active: true }],
      ['PATCH', { description: 'changed' }],
    ]);
    expect(store.rows('sys_atf_step')[0]?.['active']).toBe('true');
  });

  it('keeps the sys_element_mapping row in line with a changed reference', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, { table: 'incident' });
    seedStep(store, STEP2, TEST_ID, CFG.query, 2, { table: 'incident', field_values: 'a=b^EQ' });
    const e = await start(store);
    const ref = `sys_id={{step['${STEP1}'].record_id}}`;
    const set = await e.call('atf_step_update', { stepId: STEP2, inputs: { field_values: ref } });
    expect(set.isError).toBe(false);
    const rows = () => store.rows('sys_element_mapping');
    expect(rows()).toEqual([expect.objectContaining({ id: STEP2, value: `${ref}^EQ` })]);
    const clear = await e.call('atf_step_update', {
      stepId: STEP2,
      inputs: { field_values: 'active=true' },
    });
    expect(clear.isError).toBe(false);
    expect(rows()).toEqual([expect.objectContaining({ id: STEP2, value: '' })]);
    expect(storedValues(store, STEP2)['field_values']).toBe('active=true^EQ');
  });

  it('writes no mapping for values without a reference', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, { table: 'incident' });
    const e = await start(store);
    const r = await e.call('atf_step_update', {
      stepId: STEP1,
      inputs: { field_values: { short_description: 'x' } },
    });
    expect(r.isError).toBe(false);
    expect(store.rows('sys_element_mapping')).toEqual([]);
    expect(e.writes().filter((w) => w.url.pathname.includes('sys_element_mapping'))).toHaveLength(
      0,
    );
  });

  it('posts a value row the platform did not create', async () => {
    const store = atfStore();
    store.insert('sys_atf_step', {
      sys_id: STEP1,
      test: TEST_ID,
      step_config: CFG.impersonate,
      order: '1',
      active: 'true',
    });
    const e = await start(store);
    const r = await e.call('atf_step_update', {
      stepId: STEP1,
      inputs: { user: 'Synthetic Tester' },
    });
    expect(r.isError).toBe(false);
    const post = e.writes().find((w) => w.url.pathname === '/api/now/table/sys_variable_value');
    expect(post?.method).toBe('POST');
    expect(JSON.parse(post?.body.toString('utf8') ?? '{}')).toEqual({
      document: 'sys_atf_step',
      document_key: STEP1,
      variable: expect.any(String),
      value: USER_ID,
      order: '100',
    });
  });

  it('changes nothing when the values are refused', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.insert, 1, { table: 'incident', field_values: 'a=b^EQ' });
    const e = await start(store, { valueAcls: false });
    const err = await e.error('atf_step_update', {
      stepId: STEP1,
      inputs: { table: 'incident', field_values: { a: 'c' } },
      description: 'changed',
    });
    expect(err['code']).toBe('ATF_INPUTS_FORBIDDEN');
    expect(err['stepDeleted']).toBe(false);
    expect(store.rows('sys_atf_step')[0]?.['description']).toBe('step 1');
  });

  it('returns ATF_STEP_INCOMPLETE when a mandatory input ends up empty', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.query, 1, { table: 'incident', field_values: 'a=b^EQ' });
    const e = await start(store);
    const err = await e.error('atf_step_update', { stepId: STEP1, inputs: { field_values: '' } });
    expect(err['code']).toBe('ATF_STEP_INCOMPLETE');
    expect(err['missing']).toEqual(['field_values']);
  });

  it('needs something to change', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.query, 1);
    const e = await start(store);
    expect((await e.error('atf_step_update', { stepId: STEP1 }))['code']).toBe('VALIDATION_ERROR');
  });
});

describe('atf_step_remove and atf_step_reorder', () => {
  it('deletes a step after confirmation and renumbers the rest', async () => {
    const store = atfStore();
    const third = '3'.repeat(32);
    seedStep(store, STEP1, TEST_ID, CFG.impersonate, 1);
    seedStep(store, STEP2, TEST_ID, CFG.impersonate, 2);
    seedStep(store, third, TEST_ID, CFG.impersonate, 3);
    // The platform leaves a step's sys_element_mapping rows behind; the tool deletes them.
    store.insert('sys_element_mapping', {
      table: `var__m_atf_input_variable_${CFG.impersonate}`,
      field: 'user',
      id: STEP1,
      value: '',
    });
    const e = await start(store);
    const r = await confirmed(e, 'atf_step_remove', { stepId: STEP1 });
    expect(r.data['mappingsDeleted']).toBe(1);
    expect(store.rows('sys_element_mapping')).toEqual([]);
    expect(r.isError).toBe(false);
    expect(r.data['stepsRenumbered']).toBe(2);
    expect(steps(store).map((s) => [s['sys_id'], s['order']])).toEqual([
      [STEP2, '1'],
      [third, '2'],
    ]);
    expect(storedValues(store, STEP1)).toEqual({});
  });

  it('returns NOT_FOUND for an unknown step', async () => {
    const e = await start(atfStore());
    const first = await e.call('atf_step_remove', { stepId: '9'.repeat(32) });
    const r = await e.call('atf_step_remove', {
      stepId: '9'.repeat(32),
      confirmToken: first.data['confirmToken'],
    });
    expect((r.data['error'] as Record<string, unknown>)['code']).toBe('NOT_FOUND');
  });

  it('reorders steps from the complete list', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.impersonate, 1);
    seedStep(store, STEP2, TEST_ID, CFG.impersonate, 2);
    const e = await start(store);
    const r = await e.call('atf_step_reorder', { testId: TEST_ID, stepIds: [STEP2, STEP1] });
    expect(r.isError).toBe(false);
    expect(r.data['stepsChanged']).toBe(2);
    expect(steps(store).map((s) => s['sys_id'])).toEqual([STEP2, STEP1]);
  });

  it('refuses an incomplete list', async () => {
    const store = atfStore();
    seedStep(store, STEP1, TEST_ID, CFG.impersonate, 1);
    seedStep(store, STEP2, TEST_ID, CFG.impersonate, 2);
    const e = await start(store);
    const err = await e.error('atf_step_reorder', { testId: TEST_ID, stepIds: [STEP2] });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(e.writes()).toHaveLength(0);
  });
});

describe('suites', () => {
  it('lists and gets suites with their tests and children', async () => {
    const child = '7'.repeat(32);
    const store = atfStore({
      extra: {
        sys_atf_test_suite: [
          { sys_id: SUITE_ID, name: 'Synthetic suite', active: 'true', parent: '' },
          { sys_id: child, name: 'Child suite', active: 'true', parent: SUITE_ID },
        ],
        sys_atf_test_suite_test: [
          { sys_id: 'd'.repeat(32), test_suite: SUITE_ID, test: TEST_ID, order: '1' },
        ],
      },
    });
    const e = await start(store);
    const list = await e.call('atf_suite_list', { parentId: SUITE_ID });
    expect(list.data['count']).toBe(1);
    const r = await e.call('atf_suite_get', { id: 'Synthetic suite' });
    expect(r.isError).toBe(false);
    expect(r.data['tests']).toEqual([
      {
        testId: TEST_ID,
        name: 'Synthetic test',
        order: 1,
        abortOnFailure: false,
        linkId: 'd'.repeat(32),
      },
    ]);
    expect((r.data['childSuites'] as unknown[]).length).toBe(1);
  });

  it('creates a suite with tests linked in order', async () => {
    const store = atfStore();
    const e = await start(store);
    const r = await e.call('atf_suite_create', {
      name: 'New suite',
      parentId: SUITE_ID,
      testIds: [OTHER_TEST, TEST_ID],
    });
    expect(r.isError).toBe(false);
    const links = store.rows('sys_atf_test_suite_test');
    expect(links.map((l) => [l['test'], l['order']])).toEqual([
      [OTHER_TEST, '1'],
      [TEST_ID, '2'],
    ]);
  });

  it('refuses unknown tests before writing', async () => {
    const e = await start(atfStore());
    const err = await e.error('atf_suite_create', { name: 'x', testIds: ['9'.repeat(32)] });
    expect(err['code']).toBe('NOT_FOUND');
    expect(e.writes()).toHaveLength(0);
  });

  it('adds tests after the existing ones and reports those already linked', async () => {
    const store = atfStore({
      extra: {
        sys_atf_test_suite_test: [
          { sys_id: 'd'.repeat(32), test_suite: SUITE_ID, test: TEST_ID, order: '5' },
        ],
      },
    });
    const e = await start(store);
    const r = await e.call('atf_suite_add_tests', {
      suiteId: SUITE_ID,
      testIds: [TEST_ID, OTHER_TEST],
      abortOnFailure: true,
    });
    expect(r.isError).toBe(false);
    expect(r.data['alreadyLinked']).toHaveLength(1);
    expect(r.data['added']).toEqual([expect.objectContaining({ testId: OTHER_TEST, order: 6 })]);
    expect(store.rows('sys_atf_test_suite_test')[1]?.['abort_on_failure']).toBe('true');
  });

  it('unlinks a test after confirmation, and reports a test that was not linked', async () => {
    const store = atfStore({
      extra: {
        sys_atf_test_suite_test: [
          { sys_id: 'd'.repeat(32), test_suite: SUITE_ID, test: TEST_ID, order: '1' },
        ],
      },
    });
    const e = await start(store);
    const r = await confirmed(e, 'atf_suite_remove_test', { suiteId: SUITE_ID, testId: TEST_ID });
    expect(r.data['removed']).toBe(true);
    expect(store.rows('sys_atf_test_suite_test')).toHaveLength(0);
    const again = await confirmed(e, 'atf_suite_remove_test', {
      suiteId: SUITE_ID,
      testId: TEST_ID,
    });
    expect(again.data['removed']).toBe(false);
  });
});
