/**
 * Read-only metadata probe for M20 (SPEC §11.1–11.3, §11.5): the ATF prerequisites, table
 * hierarchy and fields, the input definitions of common step configs, how existing demo steps
 * store booleans, template values and conditions in `sys_variable_value`, how a step's `inputs`
 * glide_var reads through the Table API, the choice lists of choice inputs, and the ACLs behind
 * `requiredRoles`. Host-locked to the owner PDI; GET only. Values are printed as shapes
 * (sys_ids replaced by `<id>`, cut short).
 *
 *   npm run pdi:atf:probe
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
  'sys_atf_test',
  'sys_atf_step',
  'sys_atf_step_config',
  'atf_input_variable',
  'sys_variable_value',
  'sys_atf_test_suite',
  'sys_atf_test_suite_test',
  'sys_atf_test_result_item',
  'sys_atf_test_result_step',
  'sys_atf_agent',
];

const CONFIGS = [
  'Impersonate',
  'Record Insert',
  'Record Update',
  'Record Query',
  'Record Validation',
  'Run Server Side Script',
  'Set Field Values',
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

  // 1. Prerequisites.
  const props = await list(
    'sys_properties',
    'nameINsn_atf.runner.enabled,sn_atf.schedule.enabled,sn_atf.jasmine.version',
    ['name', 'value', 'type'],
    5,
  );
  out(
    'properties',
    props.records.map((r) => `${s(r['name'])}=${s(r['value'])} (${s(r['type'])})`),
  );
  const plugins = await list(
    'v_plugin',
    'idINcom.glide.automated_testing_framework,com.glide.continuousdelivery',
    ['id', 'active'],
    5,
  );
  out(
    'plugins',
    plugins.records.map((r) => `${s(r['id'])}=${s(r['active'])}`),
  );
  const myRoles = await list(
    'sys_user_has_role',
    'user=javascript:gs.getUserID()^role.nameINadmin,atf_test_designer,atf_test_admin,sn_cicd.sys_ci_automation',
    ['role.name', 'inherited', 'state'],
    50,
  );
  out(
    'API identity roles (of interest)',
    myRoles.records.map(
      (r) =>
        `${s(r['role.name'])}${s(r['inherited']) === 'true' ? ' (inherited)' : ''} ${s(r['state'])}`,
    ),
  );

  // 2. Hierarchy and fields.
  for (const table of TABLES) {
    const chain: string[] = [];
    let cur = table;
    for (let i = 0; i < 10 && cur !== ''; i++) {
      const obj = await list('sys_db_object', `name=${cur}`, ['name', 'super_class.name'], 2);
      const row = obj.records[0];
      if (row === undefined) {
        chain.push(`${cur}(missing)`);
        break;
      }
      chain.push(cur);
      cur = s(row['super_class.name']);
    }
    out(`hierarchy ${table}`, chain.join(' > '));
    const dict = await list(
      'sys_dictionary',
      `name=${table}^elementISNOTEMPTY`,
      ['element', 'internal_type', 'mandatory', 'reference', 'default_value'],
      400,
    );
    out(
      `fields ${table}`,
      dict.records
        .map((r) => {
          const ref = s(r['reference']);
          const dv = s(r['default_value']);
          return `${s(r['element'])}:${s(r['internal_type'])}${ref === '' ? '' : `->${ref}`}${
            s(r['mandatory']) === 'true' ? '!' : ''
          }${dv === '' ? '' : `=${shape(dv, 40)}`}`;
        })
        .sort(),
    );
  }

  // 3. Step configs and their input definitions.
  const envs = await list('sys_atf_step_env', '', ['sys_id', 'name'], 50);
  out(
    'step environments',
    envs.records.map((r) => s(r['name'])),
  );
  const cats = await list('sys_atf_step_config_category', '', ['name'], 100);
  out(
    'step config categories',
    cats.records.map((r) => s(r['name'])),
  );
  const ivFields = [
    'sys_id',
    'element',
    'label',
    'internal_type',
    'reference',
    'mandatory',
    'default_value',
    'order',
    'active',
    'dependent',
    'dependent_on_field',
    'use_dependent_field',
    'choice',
    'choice_table',
    'choice_field',
    'max_length',
    'read_only',
  ];
  const sampleVar: Record<string, string> = {};
  for (const name of CONFIGS) {
    const cfg = await list(
      'sys_atf_step_config',
      `name=${name}`,
      ['sys_id', 'name', 'step_env.name', 'category.name', 'active', 'deprecated'],
      3,
    );
    out(
      `config ${name}`,
      cfg.records.map(
        (r) =>
          `${shape(s(r['sys_id']), 40)} env=${s(r['step_env.name'])} cat=${s(r['category.name'])} active=${s(r['active'])} deprecated=${s(r['deprecated'])}`,
      ),
    );
    const id = s(cfg.records[0]?.['sys_id']);
    if (id === '') continue;
    const vars = await list('atf_input_variable', `model=${id}^ORDERBYorder`, ivFields, 50);
    out(
      `inputs ${name}`,
      vars.records.map((r) =>
        ivFields
          .filter((f) => f !== 'sys_id' && s(r[f]) !== '' && s(r[f]) !== 'false')
          .map((f) => `${f}=${shape(s(r[f]), 40)}`)
          .join(' '),
      ),
    );
    for (const r of vars.records) {
      sampleVar[`${name}.${s(r['element'])}`] = s(r['sys_id']);
    }
  }

  // 4. Stored values in existing steps, per input kind.
  for (const key of [
    'Record Insert.enforce_security',
    'Record Insert.field_values',
    'Record Insert.table',
    'Record Insert.assert_type',
    'Record Query.field_values',
    'Record Validation.field_values',
    'Impersonate.user',
    'Run Server Side Script.jasmine_version',
    'Set Field Values.field_values',
  ]) {
    const varId = sampleVar[key];
    if (varId === undefined) continue;
    const rows = await list(
      'sys_variable_value',
      `document=sys_atf_step^variable=${varId}`,
      ['value', 'order'],
      400,
    );
    const distinct = new Map<string, number>();
    for (const r of rows.records) {
      const v = shape(s(r['value']), 100);
      distinct.set(v, (distinct.get(v) ?? 0) + 1);
    }
    out(
      `stored ${key} (${rows.records.length} rows; distinct shapes, top 8)`,
      [...distinct.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8),
    );
  }
  const orders = await list('sys_variable_value', 'document=sys_atf_step', ['order'], 2000);
  const byOrder = new Map<string, number>();
  for (const r of orders.records) byOrder.set(s(r['order']), (byOrder.get(s(r['order'])) ?? 0) + 1);
  out('sys_variable_value.order values (sample of 2000)', Object.fromEntries(byOrder));

  // 5. How the `inputs` glide_var reads through the Table API (one Record Insert step).
  const riId = sampleVar['Record Insert.table'];
  if (riId !== undefined) {
    const one = await list(
      'sys_variable_value',
      `document=sys_atf_step^variable=${riId}`,
      ['document_key'],
      1,
    );
    const stepId = s(one.records[0]?.['document_key']);
    if (stepId !== '') {
      for (const fields of [
        ['inputs'],
        ['inputs.table', 'inputs.field_values', 'inputs.enforce_security'],
        ['sys_id', 'order', 'step_config', 'test', 'active', 'description', 'notes', 'timeout'],
      ]) {
        const r = await list('sys_atf_step', `sys_id=${stepId}`, fields, 1);
        const rec = r.records[0] ?? {};
        out(
          `step read fields=${fields.join(',')}`,
          Object.fromEntries(
            Object.entries(rec).map(([k, v]) => [k, shape(JSON.stringify(v), 100)]),
          ),
        );
      }
      const vals = await list(
        'sys_variable_value',
        `document=sys_atf_step^document_key=${stepId}^ORDERBYorder`,
        ['variable.element', 'value', 'order'],
        50,
      );
      out(
        'that step values',
        vals.records.map(
          (r) => `${s(r['variable.element'])}#${s(r['order'])}=${shape(s(r['value']), 60)}`,
        ),
      );
    }
  }

  // 6. Choice lists of choice inputs.
  for (const key of ['Record Insert.assert_type', 'Run Server Side Script.jasmine_version']) {
    const varId = sampleVar[key];
    if (varId === undefined) continue;
    const ch1 = await list(
      'sys_choice',
      `nameLIKE${varId}^ORnameLIKEvar__m_atf_input_variable^language=en^inactive=false`,
      ['name', 'element', 'value', 'label'],
      20,
    );
    out(
      `sys_choice for ${key}`,
      ch1.records.map(
        (r) => `${shape(s(r['name']), 60)}.${s(r['element'])}: ${s(r['value'])}=${s(r['label'])}`,
      ),
    );
    const ch2 = await list('question_choice', `question=${varId}`, ['value', 'text', 'order'], 20);
    out(
      `question_choice for ${key}`,
      ch2.records.map((r) => `${s(r['value'])}=${s(r['text'])}`),
    );
  }
  const agentStatus = await list(
    'sys_choice',
    'name=sys_atf_agent^element=status^language=en^inactive=false',
    ['value', 'label'],
    20,
  );
  out(
    'choices sys_atf_agent.status',
    agentStatus.records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
  );

  // 7. Update-set tracking evidence.
  for (const table of [
    'sys_atf_test',
    'sys_atf_step',
    'sys_atf_test_suite',
    'sys_atf_test_suite_test',
    'sys_variable_value',
  ]) {
    const n = await listRecords(client, 'sys_update_xml', {
      query: `nameSTARTSWITH${table}_`,
      fields: ['sys_id'],
      limit: 1,
    });
    out(`sys_update_xml rows named ${table}_*`, n.total);
  }

  // 8. ACLs.
  for (const table of [
    'sys_atf_test',
    'sys_atf_step',
    'sys_atf_test_suite',
    'sys_atf_test_suite_test',
    'sys_variable_value',
    'sys_atf_step_config',
    'atf_input_variable',
  ]) {
    const acls = await list(
      'sys_security_acl',
      `name=${table}^operation.nameINcreate,write,delete,read^active=true`,
      ['sys_id', 'operation.name', 'admin_overrides', 'condition', 'script'],
      30,
    );
    const shapes = [];
    for (const a of acls.records) {
      const roles = await list(
        'sys_security_acl_role',
        `sys_security_acl=${s(a['sys_id'])}`,
        ['sys_user_role.name'],
        20,
      );
      shapes.push(
        `${s(a['operation.name'])}:[${roles.records
          .map((r) => s(r['sys_user_role.name']))
          .join('|')}]${s(a['condition']) === '' ? '' : '+cond'}${
          s(a['script']).trim() === '' ? '' : '+script'
        }`,
      );
    }
    out(`ACLs ${table}`, shapes.sort());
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
