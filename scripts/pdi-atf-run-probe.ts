/**
 * Read-only metadata probe for M21 (SPEC §11.1, §11.4): the fields and choice values of the ATF
 * result tables and of `sys_atf_agent`, and the shape of recent suite results, test results and
 * step results (how they link to each other). Host-locked to the owner PDI; GET only. Values
 * are printed as shapes (sys_ids replaced by `<id>`, cut short).
 *
 *   npm run pdi:atf:run-probe
 *   npm run pdi:atf:run-probe -- --catalog   # catalog step configs and test items
 *   npm run pdi:atf:run-probe -- --runner    # runner check-ins; UI-step query over suites
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const log = createLogger({ level: 'info' });

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}
const s = (v: unknown): string => (typeof v === 'string' ? v : '');
const shape = (v: string, n = 80): string => v.replace(/[0-9a-f]{32}/g, '<id>').slice(0, n);

const TABLES = [
  'sys_atf_test_suite_result',
  'sys_atf_test_result',
  'sys_atf_test_result_item',
  'sys_atf_test_result_step',
  'sys_atf_agent',
];

/** Choice lists worth knowing (table, element). */
const CHOICES: ReadonlyArray<readonly [string, string]> = [
  ['sys_atf_test_suite_result', 'status'],
  ['sys_atf_test_result', 'status'],
  ['sys_atf_test_result_item', 'status'],
  ['sys_atf_agent', 'status'],
];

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
  const list = (table: string, query: string, fields: string[], limit = 200) =>
    listRecords(client, table, { query, fields, limit });

  if (process.argv.includes('--catalog')) return catalogProbe(list);
  if (process.argv.includes('--runner')) return runnerProbe(list);

  // 1. Fields of each table (own fields only; the hierarchy shows the parents).
  for (const table of TABLES) {
    const chain: string[] = [];
    let cur = table;
    for (let i = 0; i < 6 && cur !== ''; i++) {
      const { records } = await list('sys_db_object', `name=${cur}`, ['name', 'super_class.name']);
      const row = records[0];
      if (row === undefined) break;
      chain.push(cur);
      cur = s(row['super_class.name']);
    }
    out(`hierarchy ${table}`, chain.join(' > '));
    const dict = await list(
      'sys_dictionary',
      `name=${table}^elementISNOTEMPTY`,
      ['element', 'internal_type', 'reference'],
      400,
    );
    out(
      `fields ${table}`,
      dict.records
        .map((r) => {
          const ref = s(r['reference']);
          return `${s(r['element'])}:${s(r['internal_type'])}${ref === '' ? '' : `->${ref}`}`;
        })
        .sort(),
    );
  }

  // 2. Choice values.
  for (const [table, element] of CHOICES) {
    const { records } = await list(
      'sys_choice',
      `name=${table}^element=${element}^inactive=false`,
      ['value', 'label'],
      50,
    );
    out(
      `choices ${table}.${element}`,
      records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
    );
  }

  // 3. Recent suite results and how test and step results link to them.
  const suites = await list(
    'sys_atf_test_suite_result',
    'ORDERBYDESCsys_created_on',
    [
      'sys_id',
      'test_suite.name',
      'status',
      'success',
      'run_time',
      'parent',
      'execution_tracker',
      'rolled_up_test_success_count',
      'rolled_up_test_failure_count',
    ],
    3,
  );
  out('suite results (count shown)', suites.records.length);
  for (const r of suites.records) {
    out(
      'suite result',
      Object.fromEntries(Object.entries(r).map(([k, v]) => [k, shape(s(v), 60)])),
    );
  }
  const suite = suites.records[0];
  if (suite !== undefined) {
    const tests = await list(
      'sys_atf_test_result',
      `parent=${s(suite['sys_id'])}`,
      ['sys_id', 'test.name', 'status', 'run_time', 'first_failing_step', 'output'],
      5,
    );
    out('test results under the newest suite result', tests.records.length);
    for (const r of tests.records) {
      out(
        'test result',
        Object.fromEntries(Object.entries(r).map(([k, v]) => [k, shape(s(v), 60)])),
      );
    }
    const test = tests.records[0];
    if (test !== undefined) {
      const steps = await list(
        'sys_atf_test_result_step',
        `test_result=${s(test['sys_id'])}^ORDERBYorder`,
        [
          'sys_id',
          'order',
          'status',
          'step',
          'step.step_config.name',
          'summary',
          'output',
          'start_time',
          'run_time',
        ],
        5,
      );
      out('step results under the first test result', steps.records.length);
      for (const r of steps.records) {
        out(
          'step result',
          Object.fromEntries(Object.entries(r).map(([k, v]) => [k, shape(s(v), 60)])),
        );
      }
    }
  }

  // 4. How demo steps reference an earlier step's output in a conditions input, and the outputs
  //    of Record Insert (to compare with what switchboard stores).
  const refs = await list(
    'sys_variable_value',
    'document=sys_atf_step^valueLIKE{{step[^variable.internal_type=conditions',
    ['value', 'variable.element', 'variable.model.name'],
    8,
  );
  out(
    'demo conditions with step references',
    refs.records.map(
      (r) =>
        `${s(r['variable.model.name'])}.${s(r['variable.element'])} = ${shape(s(r['value']), 160)}`,
    ),
  );
  const outputs = await list(
    'atf_output_variable',
    'model.name=Record Insert',
    ['element', 'internal_type', 'reference'],
    20,
  );
  out(
    'Record Insert outputs',
    outputs.records.map((r) => `${s(r['element'])}:${s(r['internal_type'])}->${s(r['reference'])}`),
  );

  // 4b. One demo value row with a step reference, every field (shapes only), to compare with
  //     the rows switchboard writes (document, document_key, variable, value, order).
  const full = await list(
    'sys_variable_value',
    'document=sys_atf_step^valueLIKE{{step[^variable.element=record_id',
    [],
    2,
  );
  for (const r of full.records) {
    out(
      'demo record_id value row (all fields)',
      Object.fromEntries(
        Object.entries(r).map(([k, v]) => [
          k,
          typeof v === 'object' && v !== null ? '<ref>' : shape(s(v), 80),
        ]),
      ),
    );
  }
  const dictV = await list(
    'sys_dictionary',
    'name=sys_variable_value^elementISNOTEMPTY',
    ['element', 'internal_type'],
    50,
  );
  out(
    'fields sys_variable_value',
    dictV.records.map((r) => `${s(r['element'])}:${s(r['internal_type'])}`).sort(),
  );

  // 5. Agents (no user data printed).
  const agents = await list(
    'sys_atf_agent',
    '',
    ['status', 'type', 'browser_name', 'os_name', 'is_cloud_runner', 'headless'],
    10,
  );
  out(
    'agents',
    agents.records.map((r) =>
      ['status', 'type', 'browser_name', 'os_name', 'is_cloud_runner', 'headless']
        .map((f) => s(r[f]))
        .join('|'),
    ),
  );
  return 0;
}

type Lister = (
  table: string,
  query: string,
  fields: string[],
  limit?: number,
) => Promise<{ records: Array<Record<string, unknown>> }>;

/**
 * `--catalog`: the Service Catalog step configs (environment, inputs with types) and how demo
 * steps store their values; plus a few active catalog items with variables, to pick a test item.
 */
async function catalogProbe(list: Lister): Promise<number> {
  const configs = await list(
    'sys_atf_step_config',
    'category.nameLIKEcatalog^ORsys_nameLIKEcatalog^ORsys_nameLIKEvariable^active=true^deprecated=false^ORdeprecatedISEMPTY',
    ['sys_id', 'sys_name', 'category.name', 'step_env.name'],
    60,
  );
  out('catalog step configs', configs.records.length);
  for (const c of configs.records) {
    const id = s(c['sys_id']);
    const inputs = await list(
      'atf_input_variable',
      `model=${id}^ORDERBYorder`,
      ['element', 'internal_type', 'reference', 'mandatory', 'default_value'],
      40,
    );
    out(`config ${s(c['sys_name'])} [${s(c['step_env.name'])}; ${s(c['category.name'])}]`, {
      id,
      inputs: inputs.records.map(
        (r) =>
          `${s(r['element'])}:${s(r['internal_type'])}${s(r['reference']) === '' ? '' : `->${s(r['reference'])}`}${s(r['mandatory']) === 'true' ? '!' : ''}${s(r['default_value']) === '' ? '' : `=${shape(s(r['default_value']), 30)}`}`,
      ),
    });
    const inputIds = await list('atf_input_variable', `model=${id}`, ['sys_id'], 40);
    const ids = inputIds.records.map((r) => s(r['sys_id'])).filter((v) => v !== '');
    const samples =
      ids.length === 0
        ? { records: [] }
        : await list(
            'sys_variable_value',
            `document=sys_atf_step^variableIN${ids.join(',')}^valueISNOTEMPTY`,
            ['variable.element', 'value'],
            6,
          );
    if (samples.records.length > 0) {
      out(
        '  demo values',
        samples.records.map((r) => `${s(r['variable.element'])} = ${shape(s(r['value']), 140)}`),
      );
    }
  }
  const items = await list(
    'sc_cat_item',
    'active=true^sys_class_name=sc_cat_item^nameINStandard Laptop,Apple iPad 3,Development Laptop (PC),Sales Laptop,Developer Laptop (Mac)',
    ['sys_id', 'name'],
    10,
  );
  for (const it of items.records) {
    const vars = await list(
      'item_option_new',
      `cat_item=${s(it['sys_id'])}^active=true^ORDERBYorder`,
      ['name', 'type', 'mandatory', 'default_value'],
      30,
    );
    for (const v of vars.records.filter((r) => ['3', '5'].includes(s(r['type'])))) {
      const ch = await list(
        'question_choice',
        `question.name=${s(v['name'])}^question.cat_item=${s(it['sys_id'])}`,
        ['value', 'inactive'],
        20,
      );
      out(
        `  choices ${s(it['name'])}.${s(v['name'])}`,
        ch.records.map(
          (c) => `${s(c['value'])}${s(c['inactive']) === 'true' ? ' (inactive)' : ''}`,
        ),
      );
    }
    out(`item ${s(it['name'])}`, {
      id: s(it['sys_id']),
      variables: vars.records.map(
        (v) =>
          `${s(v['name'])}:${s(v['type'])}${s(v['mandatory']) === 'true' ? '!' : ''}${s(v['default_value']) === '' ? '' : `=${shape(s(v['default_value']), 20)}`}`,
      ),
    });
  }
  return 0;
}

/**
 * `--runner` (M21 / SPEC 1.19): how often online runners check in (two samples 75 s apart),
 * and whether "does this suite (with child suites) have an active UI step" can be answered with
 * the planned queries, for a few demo suites.
 */
async function runnerProbe(list: Lister): Promise<number> {
  const sample = async () =>
    (
      await list(
        'sys_atf_agent',
        'status=online',
        ['sys_id', 'type', 'last_checkin', 'is_cloud_runner'],
        10,
      )
    ).records.map((r) => ({
      id: s(r['sys_id']),
      type: s(r['type']),
      checkin: s(r['last_checkin']),
      cloud: s(r['is_cloud_runner']),
    }));
  const first = await sample();
  out(
    'online agents (1)',
    first.map((a) => ({ type: a.type, checkin: a.checkin, cloud: a.cloud })),
  );
  await new Promise((r) => setTimeout(r, 75_000));
  const second = await sample();
  out(
    'online agents (2, 75 s later)',
    second.map((a) => ({
      type: a.type,
      checkin: a.checkin,
      changed: first.find((f) => f.id === a.id)?.checkin !== a.checkin,
    })),
  );

  const suites = await list('sys_atf_test_suite', 'active=true^ORDERBYname', ['sys_id', 'name'], 6);
  for (const suite of suites.records) {
    const ids = [s(suite['sys_id'])];
    let level = [...ids];
    for (let d = 0; d < 5 && level.length > 0; d++) {
      const kids = await list('sys_atf_test_suite', `parentIN${level.join(',')}`, ['sys_id'], 50);
      level = kids.records.map((k) => s(k['sys_id'])).filter((k) => !ids.includes(k));
      ids.push(...level);
    }
    const links = await list(
      'sys_atf_test_suite_test',
      `test_suiteIN${ids.join(',')}`,
      ['test'],
      500,
    );
    const tests = [...new Set(links.records.map((l) => s(l['test'])).filter((t) => t !== ''))];
    const ui =
      tests.length === 0
        ? { records: [] }
        : await list(
            'sys_atf_step',
            `testIN${tests.join(',')}^active=true^step_config.step_env.name=UI`,
            ['sys_id'],
            1,
          );
    const server =
      tests.length === 0
        ? { records: [] }
        : await list(
            'sys_atf_step',
            `testIN${tests.join(',')}^active=true^step_config.step_env.name!=UI`,
            ['sys_id'],
            1,
          );
    out(`suite ${s(suite['name'])}`, {
      suites: ids.length,
      tests: tests.length,
      hasUiStep: ui.records.length > 0,
      hasOtherStep: server.records.length > 0,
    });
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('probe failed', {
        code: err.code,
        message: err.message,
        httpStatus: err.httpStatus,
        snError: err.snError,
      });
    } else {
      log.error('probe crashed', { err });
    }
    process.exitCode = 1;
  },
);
