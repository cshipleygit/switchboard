/**
 * A synthetic ATF instance for the M20 tests, on top of the in-memory Table API: step configs
 * with input definitions, a choice list, one user, and the platform behaviour confirmed on the
 * PDI (inserting a step creates one `sys_variable_value` row per input with defaults filled in;
 * deleting a step deletes its rows; without the ATF step value ACLs, POST/PATCH on
 * `sys_variable_value` answer 403). All data is synthetic.
 */
import type { SeenRequest, WriteEnv } from './generic-write.js';
import { reply } from './generic-write.js';
import { TableStore, type Row } from './catalogadmin.js';

const id = (n: number): string => n.toString(16).padStart(32, '0');

export const CFG = {
  impersonate: id(0x101),
  insert: id(0x102),
  query: id(0x103),
  script: id(0x104),
  setVars: id(0x105),
  validateVars: id(0x106),
} as const;
export const USER_ID = id(0x201);
export const TEST_ID = id(0x301);
export const STEP1 = id(0x401);
export const STEP2 = id(0x402);
export const SUITE_ID = id(0x501);
export const OTHER_TEST = id(0x302);

/** Tables for the classifier (ATF tables extend sys_metadata; `incident` for table inputs). */
export const ATF_TABLES: Record<string, string> = {
  sys_metadata: '',
  task: '',
  incident: 'task',
  sys_user: '',
  sys_atf_test: 'sys_metadata',
  sys_atf_step: 'sys_metadata',
  sys_atf_step_config: 'sys_metadata',
  sys_atf_test_suite: 'sys_metadata',
  sys_atf_test_suite_test: 'sys_metadata',
  sys_variable_value: '',
};

const input = (
  n: number,
  model: string,
  element: string,
  type: string,
  extra: Partial<Row> = {},
): Row => ({
  sys_id: id(0x1000 + n),
  model,
  element,
  label: element,
  internal_type: type,
  mandatory: 'false',
  default_value: '',
  order: String(n * 100),
  active: 'true',
  reference: '',
  dependent_on_field: '',
  ...extra,
});

export const INPUTS: Row[] = [
  input(1, CFG.impersonate, 'user', 'reference', { reference: 'sys_user', mandatory: 'true' }),
  input(2, CFG.insert, 'assert_type', 'choice', { default_value: 'record_successfully_inserted' }),
  input(3, CFG.insert, 'enforce_security', 'boolean', { default_value: 'true' }),
  input(4, CFG.insert, 'table', 'table_name', { mandatory: 'true' }),
  input(5, CFG.insert, 'field_values', 'template_value', {
    mandatory: 'true',
    dependent_on_field: 'inputs.table',
  }),
  input(6, CFG.query, 'table', 'table_name', { mandatory: 'true' }),
  input(7, CFG.query, 'field_values', 'conditions', { mandatory: 'true' }),
  input(8, CFG.script, 'script', 'script', { default_value: '(function(outputs) {})' }),
  // Catalog steps; variable_values comes before catalog_item on purpose (encoding order).
  input(9, CFG.setVars, 'variable_values', 'variable_template_value'),
  input(10, CFG.setVars, 'catalog_item', 'reference', {
    reference: 'sc_cat_item',
    mandatory: 'true',
  }),
  input(11, CFG.validateVars, 'catalog_item', 'reference', {
    reference: 'sc_cat_item',
    mandatory: 'true',
  }),
  input(12, CFG.validateVars, 'catalog_conditions', 'variable_conditions'),
];

/** A synthetic catalog item with variables of its own and of a linked variable set. */
export const ITEM_ID = id(0x801);
export const VAR_SET_ID = id(0x802);
export const VAR = {
  acrobat: id(0x811),
  notes: id(0x812),
  shared: id(0x813),
  dupItem: id(0x814),
  dupSet: id(0x815),
} as const;
export const CATALOG_ROWS: Record<string, Row[]> = {
  io_set_item: [{ sys_id: id(0x820), sc_cat_item: ITEM_ID, variable_set: VAR_SET_ID }],
  item_option_new: [
    { sys_id: VAR.acrobat, name: 'acrobat', cat_item: ITEM_ID, variable_set: '', active: 'true' },
    { sys_id: VAR.notes, name: 'Notes_text', cat_item: ITEM_ID, variable_set: '', active: 'true' },
    { sys_id: VAR.shared, name: 'shared', cat_item: '', variable_set: VAR_SET_ID, active: 'true' },
    { sys_id: VAR.dupItem, name: 'dup', cat_item: ITEM_ID, variable_set: '', active: 'true' },
    { sys_id: VAR.dupSet, name: 'dup', cat_item: '', variable_set: VAR_SET_ID, active: 'true' },
    { sys_id: id(0x816), name: 'other', cat_item: id(0x899), variable_set: '', active: 'true' },
  ],
};

export interface AtfStoreOptions {
  /** The ATF step value ACLs exist (POST/PATCH on sys_variable_value allowed). Default true. */
  readonly valueAcls?: boolean;
  readonly extra?: Record<string, Row[]>;
}

export function atfStore(options: AtfStoreOptions = {}): TableStore {
  return new TableStore(
    {
      sys_atf_step_env: [
        { sys_id: id(0x601), name: 'Server - Independent' },
        { sys_id: id(0x602), name: 'UI' },
      ],
      sys_atf_step_config_category: [{ sys_id: id(0x701), name: 'Server' }],
      sys_atf_step_config: [
        ['impersonate', 'Impersonate'],
        ['insert', 'Record Insert'],
        ['query', 'Record Query'],
        ['script', 'Run Server Side Script'],
        ['setVars', 'Set Variable Values'],
        ['validateVars', 'Validate Variable Values'],
      ].map(([k, name]) => ({
        sys_id: CFG[k as keyof typeof CFG],
        name: name as string,
        step_env: id(0x601),
        category: id(0x701),
        active: 'true',
        deprecated: 'false',
        html_description: `<p>${name as string} &amp; more</p>`,
      })),
      atf_input_variable: INPUTS.map((r) => ({ ...r })),
      sys_choice: [
        ['record_successfully_inserted', 'Record successfully inserted'],
        ['record_not_inserted', 'Record was not inserted'],
      ].map(([value, label]) => ({
        name: `var__m_atf_input_variable_${CFG.insert}`,
        element: 'assert_type',
        value: value as string,
        label: label as string,
        inactive: 'false',
        language: 'en',
        sequence: '0',
      })),
      sys_user: [{ sys_id: USER_ID, user_name: 'synthetic.tester', name: 'Synthetic Tester' }],
      sys_dictionary: [],
      sys_atf_test: [
        { sys_id: TEST_ID, name: 'Synthetic test', active: 'true', description: '' },
        { sys_id: OTHER_TEST, name: 'Other test', active: 'false', description: '' },
      ],
      sys_atf_step: [],
      sys_variable_value: [],
      sys_atf_test_suite: [
        { sys_id: SUITE_ID, name: 'Synthetic suite', active: 'true', parent: '' },
      ],
      sys_atf_test_suite_test: [],
      sys_element_mapping: [],
      ...(options.extra ?? {}),
    },
    {
      variable: 'atf_input_variable',
      step_config: 'sys_atf_step_config',
      step_env: 'sys_atf_step_env',
      category: 'sys_atf_step_config_category',
      test: 'sys_atf_test',
    },
  );
}

/** Seeds a step with value rows (like the platform does) and the given stored values. */
export function seedStep(
  store: TableStore,
  stepId: string,
  testId: string,
  configId: string,
  order: number,
  values: Record<string, string> = {},
): void {
  store.insert('sys_atf_step', {
    sys_id: stepId,
    test: testId,
    step_config: configId,
    order: String(order),
    active: 'true',
    description: `step ${order}`,
  });
  for (const def of INPUTS.filter((i) => i['model'] === configId)) {
    const element = def['element'] as string;
    store.insert('sys_variable_value', {
      document: 'sys_atf_step',
      document_key: stepId,
      variable: def['sys_id'] as string,
      value:
        values[element] ??
        (def['internal_type'] === 'boolean' && def['default_value'] === 'true'
          ? '1'
          : (def['default_value'] as string)),
      order: def['order'] as string,
    });
  }
}

const VALUE_PATH = /^\/api\/now\/table\/sys_variable_value(?:\/[0-9a-f]{32})?$/;
const STEP_PATH = /^\/api\/now\/table\/sys_atf_step(?:\/([0-9a-f]{32}))?$/;

/** Registers the store and the platform behaviour on the env. */
export function useAtfStore(env: WriteEnv, store: TableStore, options: AtfStoreOptions = {}): void {
  const handler = store.handler(
    (req) =>
      req.url.pathname === '/api/now/table/sys_dictionary' &&
      (req.url.searchParams.get('sysparm_query') ?? '').includes('internal_type=password'),
  );
  env.on(handler);
  env.on((req: SeenRequest) => {
    if (VALUE_PATH.test(req.url.pathname) && req.method !== 'GET' && options.valueAcls === false) {
      return reply(
        {
          error: {
            message: 'Operation Failed',
            detail: 'ACL Exception Insert Failed due to security constraints',
          },
        },
        403,
      );
    }
    const m = STEP_PATH.exec(req.url.pathname);
    if (m === null) return undefined;
    if (req.method === 'POST') {
      const res = handler(req);
      const stepId = (res?.body as { result: { sys_id: string } }).result.sys_id;
      const step = store.rows('sys_atf_step').find((r) => r['sys_id'] === stepId) as Row;
      for (const def of INPUTS.filter((i) => i['model'] === step['step_config'])) {
        const dv = def['default_value'] as string;
        store.insert('sys_variable_value', {
          document: 'sys_atf_step',
          document_key: stepId,
          variable: def['sys_id'] as string,
          value: def['internal_type'] === 'boolean' && dv === 'true' ? '1' : dv,
          order: def['order'] as string,
        });
      }
      return res;
    }
    if (req.method === 'DELETE' && m[1] !== undefined) {
      const res = handler(req);
      const rows = store.rows('sys_variable_value');
      for (let i = rows.length - 1; i >= 0; i--) {
        if ((rows[i] as Row)['document_key'] === m[1]) rows.splice(i, 1);
      }
      return res;
    }
    return undefined;
  });
}

/** Stored values of one step: element → value. */
export function storedValues(store: TableStore, stepId: string): Record<string, string> {
  const vars = new Map(INPUTS.map((i) => [i['sys_id'], i['element']]));
  return Object.fromEntries(
    store
      .rows('sys_variable_value')
      .filter((r) => r['document_key'] === stepId)
      .map((r) => [vars.get(r['variable']) ?? '?', r['value'] ?? '']),
  );
}
