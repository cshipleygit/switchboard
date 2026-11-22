/**
 * Read-only metadata probe for M28 (SPEC §8.16): table hierarchy and fields of the catalog
 * authoring tables, the variable type and container layout choices, the qualifier fields, the
 * variable-set kinds, update-set tracking evidence and the ACLs behind `requiredRoles`.
 * Host-locked to the owner PDI; GET only; prints field names, types, choice labels/values and
 * counts. Record values are printed only as shapes (sys_ids replaced by `<id>`).
 *
 *   npm run pdi:catalogadmin:probe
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
const shape = (v: string): string => v.replace(/[0-9a-f]{32}/g, '<id>');

const TABLES = [
  'sc_cat_item',
  'sc_cat_item_category',
  'sc_cat_item_user_criteria_mtom',
  'sc_cat_item_user_criteria_no_mtom',
  'item_option_new',
  'question',
  'question_choice',
  'item_option_new_set',
  'io_set_item',
  'catalog_ui_policy',
  'catalog_ui_policy_action',
  'catalog_script_client',
  'sc_catalog',
  'sc_category',
  'user_criteria',
  'sys_filter_option_dynamic',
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
  const count = async (table: string, query: string): Promise<number | undefined> =>
    (await listRecords(client, table, { query, fields: ['sys_id'], limit: 1 })).total;

  if (process.argv.includes('--policies')) {
    await probePolicies(list, count);
    return 0;
  }

  // 1. Hierarchy and fields.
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
    if (chain[0]?.endsWith('(missing)') === true) continue;
    const dict = await list(
      'sys_dictionary',
      `name=${table}^elementISNOTEMPTY`,
      ['element', 'internal_type', 'mandatory', 'reference', 'max_length', 'default_value'],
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
          }${dv === '' ? '' : `=${shape(dv).slice(0, 40)}`}`;
        })
        .sort(),
    );
    out(`rows ${table}`, await count(table, ''));
  }

  // 2. Choices.
  const choiceFields: Array<[string, string]> = [
    ['question', 'type'],
    ['item_option_new', 'type'],
    ['question', 'layout'],
    ['item_option_new', 'layout'],
    ['item_option_new', 'use_reference_qualifier'],
    ['question', 'use_reference_qualifier'],
    ['item_option_new_set', 'type'],
    ['catalog_script_client', 'type'],
    ['catalog_script_client', 'ui_type'],
    ['catalog_ui_policy', 'applies_to'],
    ['catalog_ui_policy_action', 'visible'],
    ['catalog_ui_policy_action', 'mandatory'],
    ['catalog_ui_policy_action', 'disabled'],
  ];
  for (const [table, field] of choiceFields) {
    const ch = await list(
      'sys_choice',
      `name=${table}^element=${field}^inactive=false^language=en^ORDERBYsequence`,
      ['label', 'value'],
      200,
    );
    out(
      `choices ${table}.${field}`,
      ch.records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
    );
  }

  // 3. How existing variables use the fields (counts only).
  const typeRows = await list('item_option_new', 'ORDERBYtype', ['type'], 10000);
  const byType = new Map<string, number>();
  for (const r of typeRows.records) byType.set(s(r['type']), (byType.get(s(r['type'])) ?? 0) + 1);
  out('variables by type value', Object.fromEntries(byType));

  for (const q of [
    'use_reference_qualifier=simple',
    'use_reference_qualifier=dynamic',
    'use_reference_qualifier=advanced',
    'reference_qualISNOTEMPTY',
    'reference_qual_conditionISNOTEMPTY',
    'dynamic_ref_qualISNOTEMPTY',
    'list_tableISNOTEMPTY',
    'lookup_tableISNOTEMPTY',
    'variable_setISNOTEMPTY',
    'cat_itemISNOTEMPTY',
    'variable_setISNOTEMPTY^cat_itemISNOTEMPTY',
  ]) {
    out(`count item_option_new ${q}`, await count('item_option_new', q));
  }

  const defaults = await list(
    'item_option_new',
    'default_valueISNOTEMPTY',
    ['default_value'],
    10000,
  );
  out('defaults non-empty / starting with javascript:', [
    defaults.records.length,
    defaults.records.filter((r) => /^\s*javascript:/i.test(s(r['default_value']))).length,
  ]);

  // Qualifier shapes (sys_ids masked) for each mode, a few each.
  for (const [mode, fields] of [
    ['simple', ['reference', 'reference_qual_condition', 'reference_qual']],
    ['dynamic', ['reference', 'dynamic_ref_qual', 'reference_qual']],
    ['advanced', ['reference', 'reference_qual']],
  ] as const) {
    const rows = await list('item_option_new', `use_reference_qualifier=${mode}`, [...fields], 3);
    out(
      `qualifier shapes ${mode}`,
      rows.records.map((r) => fields.map((f) => `${f}=${shape(s(r[f])).slice(0, 80)}`)),
    );
  }

  // Containers: field values on start/split/end rows (needs the type values from step 2).
  const containerTypes = [...byType.keys()].filter((v) => ['19', '20', '24'].includes(v));
  for (const t of containerTypes) {
    const rows = await list(
      'item_option_new',
      `type=${t}`,
      ['name', 'layout', 'display_title', 'question_text', 'order', 'cat_item', 'variable_set'],
      5,
    );
    out(
      `container rows type=${t}`,
      rows.records.map((r) => ({
        nameShape: s(r['name'])
          .replace(/[a-z0-9]/gi, 'x')
          .slice(0, 30),
        layout: s(r['layout']),
        displayTitle: s(r['display_title']),
        hasQuestion: s(r['question_text']) !== '',
        onItem: s(r['cat_item']) !== '',
        onSet: s(r['variable_set']) !== '',
      })),
    );
    const layouts = await list('item_option_new', `type=${t}`, ['layout'], 5000);
    const byLayout = new Map<string, number>();
    for (const r of layouts.records) {
      byLayout.set(s(r['layout']), (byLayout.get(s(r['layout'])) ?? 0) + 1);
    }
    out(`container layouts type=${t}`, Object.fromEntries(byLayout));
  }

  // One item with containers: order and type sequence (shape only).
  const sample = await list('item_option_new', 'type=19^cat_itemISNOTEMPTY', ['cat_item'], 1);
  const sampleItem = s(sample.records[0]?.['cat_item']);
  if (sampleItem !== '') {
    const vars = await list(
      'item_option_new',
      `cat_item=${sampleItem}^ORDERBYorder`,
      ['type', 'order', 'layout', 'name'],
      100,
    );
    out(
      'sample item form (type@order layout name-length)',
      vars.records.map(
        (r) => `${s(r['type'])}@${s(r['order'])} ${s(r['layout'])} ${s(r['name']).length}`,
      ),
    );
  }

  // Multi-row sets: do any contain containers?
  const sets = await list('item_option_new_set', '', ['type'], 1000);
  const byKind = new Map<string, number>();
  for (const r of sets.records) byKind.set(s(r['type']), (byKind.get(s(r['type'])) ?? 0) + 1);
  out('variable sets by type', Object.fromEntries(byKind));
  for (const kind of byKind.keys()) {
    out(
      `containers in sets of type ${kind}`,
      await count('item_option_new', `variable_set.type=${kind}^typeIN19,20,24`),
    );
  }

  // Categories: does `category` on the item mirror sc_cat_item_category rows?
  const withCat = await list('sc_cat_item', 'categoryISNOTEMPTY', ['sys_id', 'category'], 20);
  let mirrored = 0;
  for (const r of withCat.records) {
    const n = await count(
      'sc_cat_item_category',
      `sc_cat_item=${s(r['sys_id'])}^sc_category=${s(r['category'])}`,
    );
    if ((n ?? 0) > 0) mirrored++;
  }
  out('items with category / with a matching sc_cat_item_category row', [
    withCat.records.length,
    mirrored,
  ]);
  const multi = await list('sc_cat_item_category', 'ORDERBYsc_cat_item', ['sc_cat_item'], 5000);
  const perItem = new Map<string, number>();
  for (const r of multi.records) {
    perItem.set(s(r['sc_cat_item']), (perItem.get(s(r['sc_cat_item'])) ?? 0) + 1);
  }
  out('items with >1 category row', [...perItem.values()].filter((n) => n > 1).length);
  const catalogsShape = await list('sc_cat_item', 'sc_catalogsISNOTEMPTY', ['sc_catalogs'], 3);
  out(
    'sc_catalogs shapes',
    catalogsShape.records.map((r) => shape(s(r['sc_catalogs']))),
  );

  // UI policy condition shape (masked).
  const pol = await list(
    'catalog_ui_policy',
    'catalog_conditionsISNOTEMPTY',
    ['catalog_conditions'],
    3,
  );
  out(
    'catalog_ui_policy condition shapes',
    pol.records.map((r) => shape(s(r['catalog_conditions'])).slice(0, 120)),
  );
  const act = await list('catalog_ui_policy_action', '', ['catalog_variable', 'variable'], 3);
  out(
    'catalog_ui_policy_action variable shapes',
    act.records.map((r) => [shape(s(r['catalog_variable'])), shape(s(r['variable']))]),
  );

  // 4. Update-set tracking evidence.
  for (const table of [
    'sc_cat_item',
    'sc_cat_item_category',
    'sc_cat_item_user_criteria_mtom',
    'sc_cat_item_user_criteria_no_mtom',
    'item_option_new',
    'question_choice',
    'item_option_new_set',
    'io_set_item',
    'catalog_ui_policy',
    'catalog_ui_policy_action',
    'catalog_script_client',
  ]) {
    out(
      `sys_update_xml rows named ${table}_*`,
      await count('sys_update_xml', `nameSTARTSWITH${table}_`),
    );
  }

  // 5. ACLs (create/write/delete on the record).
  for (const table of [
    'sc_cat_item',
    'sc_cat_item_category',
    'sc_cat_item_user_criteria_mtom',
    'sc_cat_item_user_criteria_no_mtom',
    'item_option_new',
    'question_choice',
    'item_option_new_set',
    'io_set_item',
    'catalog_ui_policy',
    'catalog_ui_policy_action',
    'catalog_script_client',
  ]) {
    const acls = await list(
      'sys_security_acl',
      `name=${table}^operation.nameINcreate,write,delete,read^active=true`,
      ['sys_id', 'operation.name', 'admin_overrides', 'condition', 'script', 'advanced'],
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

type ListFn = (
  table: string,
  query: string,
  fields: string[],
  limit?: number,
) => ReturnType<typeof listRecords>;

/**
 * M29 (`--policies`): the parent-table fields and choices of catalog UI policies, their actions
 * and catalog client scripts, and how existing rows store conditions, action values and the
 * onChange variable (shapes and counts only).
 */
async function probePolicies(
  list: ListFn,
  count: (table: string, query: string) => Promise<number | undefined>,
): Promise<void> {
  for (const table of ['sys_ui_policy', 'sys_ui_policy_action', 'sys_script_client']) {
    const dict = await list(
      'sys_dictionary',
      `name=${table}^elementISNOTEMPTY`,
      ['element', 'internal_type', 'mandatory', 'reference', 'max_length', 'default_value'],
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
          }${dv === '' ? '' : `=${shape(dv).slice(0, 40)}`}`;
        })
        .sort(),
    );
  }
  for (const [table, field] of [
    ['sys_script_client', 'type'],
    ['sys_script_client', 'ui_type'],
    ['sys_ui_policy_action', 'visible'],
    ['sys_ui_policy_action', 'mandatory'],
    ['sys_ui_policy_action', 'disabled'],
    ['sys_ui_policy_action', 'cleared'],
    ['catalog_script_client', 'applies_to'],
  ] as const) {
    const ch = await list(
      'sys_choice',
      `name=${table}^element=${field}^inactive=false^language=en^ORDERBYsequence`,
      ['label', 'value'],
      50,
    );
    out(
      `choices ${table}.${field}`,
      ch.records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
    );
  }

  const pol = await list(
    'catalog_ui_policy',
    'catalog_conditionsISNOTEMPTY',
    [
      'catalog_conditions',
      'short_description',
      'on_load',
      'reverse_if_false',
      'active',
      'applies_to',
      'order',
      'run_scripts',
      'catalog_item',
      'variable_set',
    ],
    200,
  );
  // Operators seen in conditions: the bit between IO:<id> and the value.
  const ops = new Map<string, number>();
  for (const r of pol.records) {
    for (const term of s(r['catalog_conditions']).split(/\^(?:OR|NQ)?/)) {
      const m = /^IO:[0-9a-f]{32}([A-Z!=<>]+|[=!]=?)/.exec(term);
      const key = m?.[1] ?? shape(term).slice(0, 30);
      ops.set(key, (ops.get(key) ?? 0) + 1);
    }
  }
  out('catalog_ui_policy condition operators', Object.fromEntries(ops));
  out(
    'catalog_ui_policy condition shapes (multi-term)',
    pol.records
      .map((r) => shape(s(r['catalog_conditions'])))
      .filter((c) => c.includes('^IO') || c.includes('^OR'))
      .slice(0, 8)
      .map((c) => c.slice(0, 160)),
  );
  const tally = (field: string) => {
    const m = new Map<string, number>();
    for (const r of pol.records) m.set(s(r[field]), (m.get(s(r[field])) ?? 0) + 1);
    return Object.fromEntries(m);
  };
  for (const f of ['on_load', 'reverse_if_false', 'active', 'applies_to', 'run_scripts']) {
    out(`catalog_ui_policy ${f} values`, tally(f));
  }
  out(
    'catalog_ui_policy with both item and set',
    await count('catalog_ui_policy', 'catalog_itemISNOTEMPTY^variable_setISNOTEMPTY'),
  );
  out(
    'catalog_ui_policy order shapes',
    [...new Set(pol.records.map((r) => s(r['order'])))].slice(0, 10),
  );

  const acts = await list(
    'catalog_ui_policy_action',
    '',
    [
      'ui_policy',
      'catalog_variable',
      'variable',
      'visible',
      'mandatory',
      'disabled',
      'cleared',
      'order',
      'catalog_item',
      'variable_set',
    ],
    300,
  );
  for (const f of ['visible', 'mandatory', 'disabled', 'cleared', 'order']) {
    const m = new Map<string, number>();
    for (const r of acts.records) m.set(s(r[f]), (m.get(s(r[f])) ?? 0) + 1);
    out(`catalog_ui_policy_action ${f} values`, Object.fromEntries(m));
  }
  out('catalog_ui_policy_action link shapes', [
    ...new Set(
      acts.records.map(
        (r) =>
          `ui_policy=${shape(s(r['ui_policy']))} item=${shape(s(r['catalog_item']))} set=${shape(s(r['variable_set']))}`,
      ),
    ),
  ]);
  const varMatches = acts.records.filter((r) => /^IO:[0-9a-f]{32}$/.test(s(r['catalog_variable'])));
  out('catalog_ui_policy_action catalog_variable = IO:<id> / total', [
    varMatches.length,
    acts.records.length,
  ]);

  const cs = await list(
    'catalog_script_client',
    '',
    [
      'name',
      'type',
      'ui_type',
      'cat_variable',
      'applies_to',
      'active',
      'cat_item',
      'variable_set',
      'applies_catalog',
      'applies_req_item',
      'applies_sc_task',
      'field',
      'table',
    ],
    300,
  );
  for (const f of [
    'type',
    'ui_type',
    'applies_to',
    'active',
    'applies_catalog',
    'applies_req_item',
    'applies_sc_task',
    'table',
  ]) {
    const m = new Map<string, number>();
    for (const r of cs.records) m.set(s(r[f]), (m.get(s(r[f])) ?? 0) + 1);
    out(`catalog_script_client ${f} values`, Object.fromEntries(m));
  }
  out(
    'catalog_script_client cat_variable shapes',
    [...new Set(cs.records.map((r) => shape(s(r['cat_variable']))))].slice(0, 10),
  );
  out(
    'catalog_script_client field shapes',
    [...new Set(cs.records.map((r) => shape(s(r['field']))))].slice(0, 10),
  );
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
