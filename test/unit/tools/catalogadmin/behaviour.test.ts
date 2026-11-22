/**
 * Catalog UI policies and client scripts in the build and export tools (SPEC §8.16; M29).
 * The platform drops a UI policy action's policy link and the variable of actions and onChange
 * scripts on Table API writes (PLAN.md Platform facts), so builds refuse to create those; the
 * tests seed them as if made in the UI and check that builds update, keep and remove them.
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  type WriteEnv,
} from '../../../helpers/generic-write.js';
import {
  CATALOG_TABLES,
  SET_ID,
  TYPE,
  catalogStore,
  useStore,
  type TableStore,
} from '../../../helpers/catalogadmin.js';

let env: WriteEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function start(store: TableStore): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...CATALOG_TABLES },
    tiers: ['elevated'],
    profiles: ['developer'],
  });
  env.on(currentUpdateSet(false));
  useStore(env, store);
  return env;
}

const ITEM = { name: 'Synthetic desk', catalogs: ['Service Catalog'] };
const ON_CHANGE =
  'function onChange(control, oldValue, newValue, isLoading) {\n  if (isLoading) return;\n}';
const ON_LOAD = 'function onLoad() {\n  g_form.setValue("size", "small");\n}';

/** The form, with an onLoad script (which builds can create). */
function form(): Record<string, unknown> {
  return {
    item: ITEM,
    sections: [{ name: 'extras', title: 'Extras' }],
    variables: [
      {
        name: 'size',
        question: 'Size',
        type: 'Select Box',
        choices: [
          { label: 'Small', value: 'small' },
          { label: 'Large', value: 'large' },
        ],
      },
      { name: 'reason', question: 'Why large?', type: 'Multi Line Text' },
      { name: 'colour', question: 'Colour', type: 'Single Line Text', section: 'extras' },
    ],
    clientScripts: [{ name: 'Defaults', type: 'onLoad', script: ON_LOAD }],
  };
}

const POLICY = {
  name: 'Ask why when large',
  when: [{ variable: 'size', operator: '=', value: 'large' }],
  actions: [{ variable: 'reason', visible: true, mandatory: true }],
};
const WATCHER = { name: 'Size changed', type: 'onChange', variable: 'size', script: ON_CHANGE };

/** The whole definition, as the export returns it once the UI-made records exist. */
function definition(): Record<string, unknown> {
  const d = form();
  d['uiPolicies'] = [POLICY];
  d['clientScripts'] = [...(d['clientScripts'] as unknown[]), WATCHER];
  return d;
}

const idOf = (store: TableStore, table: string, field: string, value: string): string =>
  store.rows(table).find((r) => r[field] === value)?.['sys_id'] ?? '';

/** Adds the policy, its action and the onChange script the way the UI stores them. */
function madeInTheUi(store: TableStore): { policy: string; action: string; watcher: string } {
  const item = idOf(store, 'sc_cat_item', 'name', ITEM.name);
  const size = idOf(store, 'item_option_new', 'name', 'size');
  const reason = idOf(store, 'item_option_new', 'name', 'reason');
  const policy = store.insert('catalog_ui_policy', {
    short_description: POLICY.name,
    catalog_item: item,
    applies_to: 'item',
    catalog_conditions: `IO:${size}=large^EQ`,
    on_load: 'true',
    reverse_if_false: 'true',
    order: '100',
  })['sys_id'] as string;
  const action = store.insert('catalog_ui_policy_action', {
    ui_policy: policy,
    catalog_item: item,
    catalog_variable: `IO:${reason}`,
    variable: 'reason',
    visible: 'true',
    mandatory: 'true',
    disabled: 'ignore',
  })['sys_id'] as string;
  const watcher = store.insert('catalog_script_client', {
    name: WATCHER.name,
    type: 'onChange',
    cat_item: item,
    cat_variable: `IO:${size}`,
    script: ON_CHANGE,
    ui_type: '10',
    applies_to: 'item',
  })['sys_id'] as string;
  return { policy, action, watcher };
}

async function built(): Promise<{ store: TableStore; e: WriteEnv }> {
  const store = catalogStore();
  const e = await start(store);
  const r = await e.call('catalog_item_build', form());
  expect(r.isError, JSON.stringify(r.data)).toBe(false);
  madeInTheUi(store);
  return { store, e };
}

const tableOf = (w: { method: string; url: URL }): string =>
  `${w.method} ${w.url.pathname.split('/')[4]}`;

describe('catalog_item_build: client scripts', () => {
  it('creates an onLoad script after the form (ui_type all by default) and re-runs unchanged', async () => {
    const store = catalogStore();
    const e = await start(store);
    const r = await e.call('catalog_item_build', form());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(e.writes().map(tableOf).at(-1)).toBe('POST catalog_script_client');
    expect(store.rows('catalog_script_client')[0]).toMatchObject({
      name: 'Defaults',
      type: 'onLoad',
      script: ON_LOAD,
      ui_type: '10',
      applies_to: 'item',
      cat_item: idOf(store, 'sc_cat_item', 'name', ITEM.name),
    });
    expect(store.rows('catalog_script_client')[0]?.['cat_variable']).toBeUndefined();
    const before = e.writes().length;
    const again = await e.call('catalog_item_build', form());
    expect(again.data['counts']).toMatchObject({ clientScript: { unchanged: 1 } });
    expect(e.writes().length).toBe(before);
  });
});

describe('catalog_item_build: what the Table API cannot write', () => {
  it('refuses a new UI policy, a new action and a new onChange script, writing nothing', async () => {
    const store = catalogStore();
    const e = await start(store);
    const err = await e.error('catalog_item_build', { ...definition(), dryRun: true });
    expect(err['code']).toBe('VALIDATION_ERROR');
    const problems = err['problems'] as Array<{ path: string; message: string }>;
    expect(problems.map((p) => p.path)).toEqual([
      'uiPolicies[0].name',
      'clientScripts[1].variable',
    ]);
    expect(problems[0]?.message).toContain('Create it in the UI');
    expect(e.writes()).toHaveLength(0);

    await e.call('catalog_item_build', form());
    const { policy } = madeInTheUi(store);
    const withNewAction = definition();
    withNewAction['uiPolicies'] = [
      { ...POLICY, actions: [...POLICY.actions, { variable: 'colour', visible: false }] },
    ];
    const before = e.writes().length;
    const err2 = await e.error('catalog_item_build', withNewAction);
    expect((err2['problems'] as Array<{ path: string }>).map((p) => p.path)).toEqual([
      'uiPolicies[0].actions[1]',
    ]);
    expect(e.writes().length).toBe(before);
    expect(store.rows('catalog_ui_policy_action').every((a) => a['ui_policy'] === policy)).toBe(
      true,
    );

    const moved = definition();
    (moved['clientScripts'] as Array<Record<string, unknown>>)[1] = {
      ...WATCHER,
      variable: 'reason',
    };
    const err3 = await e.error('catalog_item_build', moved);
    expect((err3['problems'] as Array<{ path: string }>).map((p) => p.path)).toEqual([
      'clientScripts[1].variable',
    ]);
  });
});

describe('catalog_item_build: UI-made policies and onChange scripts', () => {
  it('matches them on a re-run: nothing written', async () => {
    const { e } = await built();
    const before = e.writes().length;
    const r = await e.call('catalog_item_build', definition());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(e.writes().length).toBe(before);
    expect(r.data['counts']).toMatchObject({
      uiPolicy: { unchanged: 1 },
      uiPolicyAction: { unchanged: 1 },
      clientScript: { unchanged: 2 },
    });
  });

  it('updates only the condition, action flags or script body that changed', async () => {
    const { store, e } = await built();
    const before = e.writes().length;
    const def = definition();
    def['uiPolicies'] = [
      {
        ...POLICY,
        when: [{ variable: 'size', operator: '!=', value: 'small' }],
        onLoad: false,
        actions: [{ variable: 'reason', visible: true }],
      },
    ];
    (def['clientScripts'] as Array<Record<string, unknown>>)[1] = {
      ...WATCHER,
      script: `${ON_CHANGE}\n`,
      uiType: 'mobile',
    };
    const r = await e.call('catalog_item_build', def);
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const writes = e.writes().slice(before);
    expect(writes.map(tableOf)).toEqual([
      'PATCH catalog_ui_policy',
      'PATCH catalog_ui_policy_action',
      'PATCH catalog_script_client',
    ]);
    const size = idOf(store, 'item_option_new', 'name', 'size');
    const json = (i: number) => JSON.parse(writes[i]?.body.toString('utf8') ?? '{}') as unknown;
    expect(json(0)).toEqual({ catalog_conditions: `IO:${size}!=small^EQ`, on_load: false });
    expect(json(1)).toEqual({ mandatory: 'ignore' });
    expect(json(2)).toEqual({ script: `${ON_CHANGE}\n`, ui_type: '1' });
  });

  it('builds OR, unary and IN conditions, with set variables and a variable created in the same run', async () => {
    const { store, e } = await built();
    store.insert('item_option_new', {
      name: 'contact_phone',
      type: TYPE.singleLine,
      variable_set: SET_ID,
      order: '100',
    });
    const phone = idOf(store, 'item_option_new', 'name', 'contact_phone');
    const def = definition();
    def['variableSets'] = ['contact_set'];
    (def['variables'] as unknown[]).push({
      name: 'budget',
      question: 'Budget',
      type: 'Single Line Text',
    });
    def['uiPolicies'] = [
      {
        ...POLICY,
        match: 'any',
        when: [
          { variable: 'contact_phone', operator: 'ISEMPTY' },
          { variable: 'size', operator: 'IN', value: 'small,large' },
          { variable: 'budget', operator: 'ISNOTEMPTY' },
        ],
      },
    ];
    const r = await e.call('catalog_item_build', def);
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const size = idOf(store, 'item_option_new', 'name', 'size');
    const budget = idOf(store, 'item_option_new', 'name', 'budget');
    expect(store.rows('catalog_ui_policy')[0]?.['catalog_conditions']).toBe(
      `IO:${phone}ISEMPTY^ORIO:${size}INsmall,large^ORIO:${budget}ISNOTEMPTY^EQ`,
    );
  });

  it('reports every condition and script problem at once', async () => {
    const { e } = await built();
    const def = definition();
    def['uiPolicies'] = [
      {
        ...POLICY,
        when: [
          { variable: 'nope', operator: '=', value: 'x' },
          { variable: 'size', operator: 'ISEMPTY', value: 'x' },
          { variable: 'size', operator: '=' },
          { variable: 'size', operator: '=', value: 'a^ORb' },
          { variable: 'size', operator: 'LIKE', value: 'javascript:gs.getUserID()' },
          { variable: 'extras', operator: 'ISNOTEMPTY' },
        ],
        actions: [{ variable: 'reason' }, { variable: 'reason', visible: true }],
      },
      POLICY,
    ];
    def['clientScripts'] = [
      { name: 'No variable', type: 'onChange', script: 'x' },
      { name: 'Extra variable', type: 'onLoad', variable: 'size', script: 'x' },
    ];
    const before = e.writes().length;
    const err = await e.error('catalog_item_build', def);
    expect(err['code']).toBe('VALIDATION_ERROR');
    const paths = (err['problems'] as Array<{ path: string }>).map((p) => p.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'uiPolicies[0].when[0].variable',
        'uiPolicies[0].when[1].value',
        'uiPolicies[0].when[2].value',
        'uiPolicies[0].when[3].value',
        'uiPolicies[0].when[4].value',
        'uiPolicies[0].when[5].variable',
        'uiPolicies[0].actions[0]',
        'uiPolicies[0].actions[1].variable',
        'uiPolicies[1].name',
        'clientScripts[0].variable',
        'clientScripts[1].variable',
      ]),
    );
    expect(e.writes().length).toBe(before);
  });

  it('refuses to delete a variable a kept policy still uses', async () => {
    const { e } = await built();
    const err = await e.error('catalog_item_build', {
      item: ITEM,
      remove: { variables: ['reason'] },
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(err['problems'])).toContain('UI policy Ask why when large still uses it');
  });

  it('remove deletes the policy (actions first) and the script after confirmation', async () => {
    const { store, e } = await built();
    const before = e.writes().length;
    const args = {
      item: ITEM,
      remove: { uiPolicies: [POLICY.name], clientScripts: [WATCHER.name] },
    };
    const first = await e.call('catalog_item_build', args);
    expect(first.data['status']).toBe('confirmation_required');
    const r = await e.call('catalog_item_build', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(e.writes().slice(before).map(tableOf)).toEqual([
      'DELETE catalog_ui_policy_action',
      'DELETE catalog_ui_policy',
      'DELETE catalog_script_client',
    ]);
    expect(store.rows('catalog_ui_policy')).toHaveLength(0);
    expect(store.rows('catalog_script_client').map((s) => s['name'])).toEqual(['Defaults']);
  });

  it('keeps unlisted policies, actions and scripts as unmanaged; removeUnlisted deletes them', async () => {
    const { store, e } = await built();
    store.insert('catalog_ui_policy_action', {
      ui_policy: idOf(store, 'catalog_ui_policy', 'short_description', POLICY.name),
      catalog_item: idOf(store, 'sc_cat_item', 'name', ITEM.name),
      catalog_variable: `IO:${idOf(store, 'item_option_new', 'name', 'colour')}`,
      variable: 'colour',
      visible: 'false',
      mandatory: 'ignore',
      disabled: 'ignore',
    });
    const lean = { ...definition(), clientScripts: form()['clientScripts'] };
    const kept = await e.call('catalog_item_build', { ...lean, dryRun: true });
    expect(kept.data['plan']).toMatchObject({
      uiPolicyAction: { unmanaged: ['Ask why when large/colour'] },
      clientScript: { unmanaged: ['Size changed'] },
    });
    const args = { ...lean, removeUnlisted: true };
    const first = await e.call('catalog_item_build', args);
    const r = await e.call('catalog_item_build', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(store.rows('catalog_ui_policy_action').map((a) => a['variable'])).toEqual(['reason']);
    expect(store.rows('catalog_script_client').map((s) => s['name'])).toEqual(['Defaults']);
  });
});

describe('catalog_variable_set_build: client scripts and UI policies', () => {
  it('links an onLoad script to the set and refuses a new policy', async () => {
    const store = catalogStore();
    const e = await start(store);
    const set = {
      set: { internalName: 'synthetic_rows', title: 'Rows', kind: 'single_row' },
      variables: [
        { name: 'needs_parking', question: 'Parking?', type: 'Yes / No' },
        { name: 'plate', question: 'Plate', type: 'Single Line Text' },
      ],
      clientScripts: [
        { name: 'Set loaded', type: 'onLoad', script: 'function onLoad() {}', uiType: 'desktop' },
      ],
    };
    const r = await e.call('catalog_variable_set_build', set);
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const setId = idOf(store, 'item_option_new_set', 'internal_name', 'synthetic_rows');
    expect(store.rows('catalog_script_client')[0]).toMatchObject({
      applies_to: 'set',
      variable_set: setId,
      ui_type: '0',
      type: 'onLoad',
    });
    const err = await e.error('catalog_variable_set_build', {
      ...set,
      uiPolicies: [
        {
          name: 'Plate when parking',
          when: [{ variable: 'needs_parking', operator: '=', value: 'Yes' }],
          actions: [{ variable: 'plate', visible: true }],
        },
      ],
    });
    expect((err['problems'] as Array<{ path: string }>).map((p) => p.path)).toEqual([
      'uiPolicies[0].name',
    ]);
  });
});

describe('catalog_item_export: UI policies and client scripts', () => {
  it('exports them by variable name and round-trips with no writes', async () => {
    const { e } = await built();
    const r = await e.call('catalog_item_export', { id: ITEM.name });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const def = r.data['definition'] as Record<string, unknown>;
    expect(def['uiPolicies']).toEqual([POLICY]);
    expect(def['clientScripts']).toEqual([
      { name: 'Defaults', type: 'onLoad', script: ON_LOAD, uiType: 'all' },
      { ...WATCHER, uiType: 'all' },
    ]);
    expect(r.data['notExpressible']).toEqual([]);
    const before = e.writes().length;
    const rebuilt = await e.call('catalog_item_build', def);
    expect(rebuilt.isError, JSON.stringify(rebuilt.data)).toBe(false);
    expect(e.writes().length).toBe(before);
  });

  it('lists conditions and script types the shape cannot hold', async () => {
    const { store, e } = await built();
    const itemId = idOf(store, 'sc_cat_item', 'name', ITEM.name);
    const size = idOf(store, 'item_option_new', 'name', 'size');
    store.insert('catalog_ui_policy', {
      short_description: 'Grouped',
      catalog_item: itemId,
      order: '200',
      catalog_conditions: `IO:${size}=small^NQIO:${size}=large^EQ`,
    });
    store.insert('catalog_ui_policy', {
      short_description: 'Mixed',
      catalog_item: itemId,
      order: '300',
      catalog_conditions: `IO:${size}=small^IO:${size}=large^ORIO:${size}ISEMPTY^EQ`,
    });
    store.insert('catalog_script_client', { name: 'Cell', type: 'onCellEdit', cat_item: itemId });
    const r = await e.call('catalog_item_export', { id: itemId });
    expect(r.data['notExpressible']).toEqual([
      'UI policy Grouped: its condition has several OR groups (^NQ)',
      'UI policy Mixed: its condition mixes AND and OR',
      'client script Cell: type onCellEdit',
    ]);
  });

  it('cuts long scripts only to fit the result limit', async () => {
    const store = catalogStore();
    const e = await start(store);
    const def = form();
    // Three scripts near the 100,000-char limit are more than the 256 KiB result limit.
    def['clientScripts'] = ['Big 1', 'Big 2', 'Big 3'].map((name) => ({
      name,
      type: 'onLoad',
      script: `function onLoad() {\n${'// x\n'.repeat(19_000)}}`,
    }));
    const built2 = await e.call('catalog_item_build', def);
    expect(built2.isError, JSON.stringify(built2.data)).toBe(false);
    const r = await e.call('catalog_item_export', { id: ITEM.name });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data['truncated']).toEqual(['clientScripts[0].script']);
  });
});
