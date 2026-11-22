/** Catalog authoring (SPEC §8.16, §10.2 item 6; M28). Synthetic data only. */
import { afterEach, describe, expect, it } from 'vitest';
import {
  UPDATE_SET_ID,
  WRITE_TABLES,
  createWriteEnv,
  currentUpdateSet,
  reply,
  type WriteEnv,
  type WriteEnvOptions,
} from '../../../helpers/generic-write.js';
import {
  CATALOG_ID,
  CATALOG_TABLES,
  CATEGORY_ID,
  CRITERIA_ID,
  DYN_ID,
  FLOW_ID,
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

async function start(
  store: TableStore,
  options: WriteEnvOptions & { isDefault?: boolean } = {},
): Promise<WriteEnv> {
  env = await createWriteEnv({
    tables: { ...WRITE_TABLES, ...CATALOG_TABLES },
    tiers: ['elevated'],
    profiles: ['developer'],
    ...options,
  });
  env.on(currentUpdateSet(options.isDefault === true));
  useStore(env, store);
  return env;
}

const ADVANCED =
  'javascript:new global.SyntheticRefQual().forUser(current.variables.requested_for)';
const DEFAULT_SCRIPT = 'javascript:gs.getUser().getManagerID()';

/** A full definition, the way a filled-in spreadsheet would come through. */
function fullDefinition(): Record<string, unknown> {
  return {
    item: {
      name: 'Synthetic laptop',
      catalogs: ['Service Catalog'],
      categories: ['Hardware'],
      shortDescription: 'Order a laptop',
      flow: 'Fulfil laptop',
      availableFor: ['Everyone'],
    },
    sections: [
      { name: 'who', title: 'Who is it for', showTitle: true },
      { name: 'what', title: 'What', layout: '2 Columns Wide, one side, then the other' },
    ],
    variables: [
      {
        name: 'requested_for',
        question: 'Requested for',
        type: 'Reference',
        section: 'who',
        mandatory: true,
        reference: { table: 'sys_user', qualifier: 'active=true^ORDERBYname' },
        defaultValue: 'javascript:gs.getUserID()',
      },
      {
        name: 'approver',
        question: 'Approver',
        type: 'Reference',
        reference: { table: 'sys_user', qualifierScript: ADVANCED },
        defaultValue: DEFAULT_SCRIPT,
      },
      {
        name: 'watchers',
        question: 'Watchers',
        type: 'List Collector',
        reference: { table: 'sys_user', dynamicFilter: 'Me' },
      },
      {
        name: 'model',
        question: 'Model',
        type: 'Select Box',
        section: 'what',
        choices: [{ label: 'Small' }, { label: 'Large', value: 'large', price: 200 }],
      },
      {
        name: 'office',
        question: 'Office',
        type: 'Lookup Select Box',
        lookup: { table: 'cmn_location', valueField: 'name', labelFields: ['name', 'city'] },
      },
      { name: 'notes', question: 'Notes', type: 'Multi Line Text', column: 2 },
      { name: 'pin', question: 'PIN', type: 'Masked', section: null, defaultValue: '1234' },
    ],
    variableSets: ['contact_set'],
  };
}

const body = (buf: Buffer): Record<string, unknown> =>
  JSON.parse(buf.toString('utf8') || '{}') as Record<string, unknown>;

describe('catalog_item_build: a new item', () => {
  it('creates the item, its links, the form in order, choices and the set attachment', async () => {
    const store = catalogStore();
    const e = await start(store);
    const r = await e.call('catalog_item_build', fullDefinition());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data['created']).toBe(true);
    expect(r.data['updateSet']).toEqual({ sysId: UPDATE_SET_ID, name: 'Synthetic work' });

    const writes = e.writes().map((w) => `${w.method} ${w.url.pathname.split('/')[4]}`);
    expect(writes).toEqual([
      'POST sc_cat_item',
      'POST sc_cat_item_category',
      'POST sc_cat_item_user_criteria_mtom',
      ...Array<string>(12).fill('POST item_option_new'),
      'POST question_choice',
      'POST question_choice',
      'POST io_set_item',
    ]);

    const item = store.rows('sc_cat_item')[0] ?? {};
    expect(item).toMatchObject({
      name: 'Synthetic laptop',
      sc_catalogs: CATALOG_ID,
      category: CATEGORY_ID,
      flow_designer_flow: FLOW_ID,
      active: 'true',
    });
    const itemId = item['sys_id'];
    const form = store.find('item_option_new', `cat_item=${itemId}^ORDERBYorder`);
    expect(form.map((v) => `${v['name']}@${v['order']}`)).toEqual([
      'who@100',
      'requested_for@200',
      'approver@300',
      'watchers@400',
      'who_end@500',
      'what@600',
      'model@700',
      'office@800',
      'what_split@900',
      'notes@1000',
      'what_end@1100',
      'pin@1200',
    ]);
    const byName = new Map(form.map((v) => [v['name'], v]));
    expect(byName.get('who')).toMatchObject({
      type: TYPE.start,
      question_text: 'Who is it for',
      display_title: 'true',
      layout: 'normal',
    });
    expect(byName.get('what')).toMatchObject({ layout: '2down' });
    expect(byName.get('what_split')?.['type']).toBe(TYPE.split);
    expect(byName.get('requested_for')).toMatchObject({
      type: TYPE.reference,
      reference: 'sys_user',
      use_reference_qualifier: 'simple',
      reference_qual_condition: 'active=true^ORDERBYname',
      default_value: 'javascript:gs.getUserID()',
      mandatory: 'true',
    });
    expect(byName.get('approver')).toMatchObject({
      use_reference_qualifier: 'advanced',
      reference_qual: ADVANCED,
      default_value: DEFAULT_SCRIPT,
    });
    expect(byName.get('watchers')).toMatchObject({
      list_table: 'sys_user',
      use_reference_qualifier: 'dynamic',
      dynamic_ref_qual: DYN_ID,
    });
    expect(byName.get('office')).toMatchObject({
      lookup_table: 'cmn_location',
      lookup_value: 'name',
      lookup_label: 'name,city',
    });
    const choices = store.rows('question_choice');
    expect(choices.map((c) => [c['text'], c['value'], c['order'], c['misc'] ?? ''])).toEqual([
      ['Small', 'Small', '100', ''],
      ['Large', 'large', '200', '200'],
    ]);
    expect(choices.every((c) => c['question'] === byName.get('model')?.['sys_id'])).toBe(true);
    expect(store.rows('io_set_item')[0]).toMatchObject({
      variable_set: SET_ID,
      sc_cat_item: itemId,
    });
    expect(store.rows('sc_cat_item_user_criteria_mtom')[0]).toMatchObject({
      user_criteria: CRITERIA_ID,
    });

    // Every write was checked against sys_update_xml.
    const checks = e.requests.filter((q) => q.url.pathname === '/api/now/table/sys_update_xml');
    expect(checks).toHaveLength(e.writes().length);
  });

  it('never puts a stored javascript: value into a query (SPEC §10.2 item 6)', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', { ...fullDefinition(), dryRun: true });
    await e.call('catalog_item_build', fullDefinition());
    await e.call('catalog_item_build', fullDefinition());
    for (const q of e.requests) {
      const search = decodeURIComponent(q.url.search);
      expect(search).not.toContain('SyntheticRefQual');
      expect(search).not.toContain('getManagerID');
    }
  });

  it('a re-run writes nothing', async () => {
    const store = catalogStore();
    const e = await start(store);
    expect((await e.call('catalog_item_build', fullDefinition())).isError).toBe(false);
    const before = e.writes().length;
    const r = await e.call('catalog_item_build', fullDefinition());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(e.writes().length).toBe(before);
    expect(r.data['created']).toBe(false);
    const counts = r.data['counts'] as Record<string, Record<string, number>>;
    expect(counts['variable']).toMatchObject({ create: 0, update: 0, unchanged: 7 });
    expect(counts['section']).toMatchObject({ unchanged: 2 });
    expect(counts['choice']).toMatchObject({ unchanged: 2 });
  });

  it('adds one variable after another and touches nothing else', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', fullDefinition());
    const before = e.writes().length;
    const r = await e.call('catalog_item_build', {
      item: { name: 'Synthetic laptop', catalogs: ['Service Catalog'] },
      variables: [
        { name: 'phone', question: 'Phone', type: 'Single Line Text', after: 'approver' },
      ],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const added = e.writes().slice(before);
    expect(added).toHaveLength(1);
    expect(body(added[0]?.body ?? Buffer.alloc(0))).toMatchObject({ name: 'phone', order: 350 });
    expect((r.data['unmanaged'] as Record<string, string[]>)['variable']).toContain('notes');
  });

  it('renumbers only the neighbours when a gap is too small', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', fullDefinition());
    const itemId = store.rows('sc_cat_item')[0]?.['sys_id'];
    // Squeeze approver and watchers right after requested_for.
    for (const [name, order] of [
      ['approver', '201'],
      ['watchers', '202'],
    ] as const) {
      const row = store.rows('item_option_new').find((v) => v['name'] === name);
      if (row !== undefined) row['order'] = order;
    }
    const before = e.writes().length;
    const r = await e.call('catalog_item_build', {
      item: { id: itemId, name: 'Synthetic laptop', catalogs: [CATALOG_ID] },
      variables: [
        { name: 'phone', question: 'Phone', type: 'Single Line Text', after: 'approver' },
      ],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const names = e
      .writes()
      .slice(before)
      .map((w) => `${w.method}:${String(body(w.body)['name'] ?? w.url.pathname.slice(-4))}`);
    // phone is created; watchers moves; nothing else is written.
    expect(names).toHaveLength(2);
    expect(r.data['reordered']).toEqual(['watchers']);
    const form = store.find('item_option_new', `cat_item=${itemId}^ORDERBYorder`);
    expect(form.slice(1, 5).map((v) => v['name'])).toEqual([
      'requested_for',
      'approver',
      'phone',
      'watchers',
    ]);
  });
});

describe('catalog_item_build: validation', () => {
  it('reports every problem at once and writes nothing', async () => {
    const store = catalogStore();
    const e = await start(store);
    const err = await e.error('catalog_item_build', {
      item: { name: 'Broken', catalogs: ['No such catalog'], flow: 'nope' },
      sections: [{ name: 'one', layout: 'Three columns' }],
      variables: [
        { name: 'a', question: 'A', type: 'Telepathy' },
        { name: 'b', question: 'B', type: 'Container Start' },
        { name: 'c', question: 'C', type: 'Yes / No', choices: [{ label: 'x' }] },
        {
          name: 'd',
          question: 'D',
          type: 'Reference',
          reference: { table: 'sys_user', qualifier: 'no_field=1' },
        },
        {
          name: 'e',
          question: 'E',
          type: 'Reference',
          reference: { table: 'sys_user', qualifier: 'active=javascript:gs.log(1)' },
        },
        {
          name: 'f',
          question: 'F',
          type: 'Reference',
          reference: { table: 'sys_user', qualifierScript: 'gs.log(1)' },
        },
        { name: 'g', question: 'G', type: 'Single Line Text', after: 'nowhere' },
        { name: 'h', question: 'H', type: 'Single Line Text', section: 'one', column: 2 },
        { name: 'i', question: 'I', type: 'Select Box' },
        { name: 'j', question: 'J', type: 'Single Line Text', fields: { order: 5 } },
        { name: 'a', question: 'A again', type: 'Single Line Text' },
      ],
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    const paths = (err['problems'] as Array<{ path: string }>).map((p) => p.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'item.catalogs[0]',
        'item.flow',
        'sections[0].layout',
        'variables[0].type',
        'variables[1].type',
        'variables[2].choices',
        'variables[3].reference.qualifier',
        'variables[4].reference.qualifier',
        'variables[5].reference.qualifierScript',
        'variables[6].after',
        'variables[7].column',
        'variables[8].choices',
        'variables[9].fields.order',
        'variables[10].name',
      ]),
    );
    expect(e.writes()).toHaveLength(0);
  });

  it('refuses the Default update set', async () => {
    const e = await start(catalogStore(), { isDefault: true });
    const err = await e.error('catalog_item_build', fullDefinition());
    expect(err['code']).toBe('DEFAULT_UPDATE_SET');
    expect(e.writes()).toHaveLength(0);
  });

  it('answers REFERENCE_AMBIGUOUS when two items share the name in the first catalog', async () => {
    const store = catalogStore({
      sc_cat_item: [
        { name: 'Twin', sc_catalogs: CATALOG_ID, sys_class_name: 'sc_cat_item' },
        { name: 'Twin', sc_catalogs: CATALOG_ID, sys_class_name: 'sc_cat_item' },
      ],
    });
    const e = await start(store);
    const err = await e.error('catalog_item_build', {
      item: { name: 'Twin', catalogs: ['Service Catalog'] },
    });
    expect(err['code']).toBe('REFERENCE_AMBIGUOUS');
  });

  it('is hidden without the elevated tier; the export stays', async () => {
    const e = await start(catalogStore(), { tiers: ['write'], profiles: ['admin'] });
    const names = (await e.harness.client.listTools()).tools.map((t) => t.name);
    expect(names).toContain('catalog_item_export');
    expect(names).not.toContain('catalog_item_build');
    expect(names).not.toContain('catalog_variable_set_build');
  });
});

describe('catalog_item_build: dry run and removal', () => {
  it('dryRun returns the plan and writes nothing', async () => {
    const e = await start(catalogStore());
    const r = await e.call('catalog_item_build', { ...fullDefinition(), dryRun: true });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(r.data['dryRun']).toBe(true);
    const plan = r.data['plan'] as Record<string, { create: string[] }>;
    expect(plan['variable']?.create).toHaveLength(7);
    expect(plan['section']?.create).toEqual(['who', 'what']);
    expect(r.data['writes']).toBe(18);
    expect(e.writes()).toHaveLength(0);
  });

  it('remove deletes a variable and its choices after confirmation', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', fullDefinition());
    const before = e.writes().length;
    const args = {
      item: { name: 'Synthetic laptop', catalogs: ['Service Catalog'] },
      remove: { variables: ['model'] },
    };
    const first = await e.call('catalog_item_build', args);
    expect(first.data['status']).toBe('confirmation_required');
    expect(e.writes().length).toBe(before);
    const r = await e.call('catalog_item_build', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const deletes = e
      .writes()
      .slice(before)
      .filter((w) => w.method === 'DELETE');
    expect(deletes.map((w) => w.url.pathname.split('/')[4])).toEqual([
      'question_choice',
      'question_choice',
      'item_option_new',
    ]);
    expect(store.rows('question_choice')).toHaveLength(0);
    expect(store.rows('item_option_new').some((v) => v['name'] === 'model')).toBe(false);
  });

  it('removeUnlisted deletes what is not listed and detaches sets, never deleting a set', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', fullDefinition());
    const def = fullDefinition();
    const vars = def['variables'] as Array<Record<string, unknown>>;
    const args = {
      ...def,
      variables: vars.filter((v) => v['name'] !== 'notes'),
      variableSets: [],
      removeUnlisted: true,
    };
    const dry = await e.call('catalog_item_build', { ...args, dryRun: true });
    const plan = dry.data['plan'] as Record<string, { remove: string[] }>;
    expect(plan['variable']?.remove).toEqual(['notes']);
    expect(plan['variableSet']?.remove).toEqual(['contact_set']);
    const first = await e.call('catalog_item_build', args);
    const r = await e.call('catalog_item_build', {
      ...args,
      confirmToken: first.data['confirmToken'],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(store.rows('io_set_item')).toHaveLength(0);
    expect(store.rows('item_option_new_set')).toHaveLength(1);
    expect(store.rows('item_option_new').some((v) => v['name'] === 'notes')).toBe(false);
  });

  it('stops at the first failure with completed, failed and notAttempted', async () => {
    const store = catalogStore();
    const e = await start(store);
    let posts = 0;
    e.on(({ method, url }) => {
      if (method !== 'POST' || !url.pathname.endsWith('/item_option_new')) return undefined;
      posts++;
      return posts === 3 ? reply({ error: { message: 'synthetic failure' } }, 400) : undefined;
    });
    const err = await e.error('catalog_item_build', fullDefinition());
    expect(err['code']).toBe('SN_BAD_REQUEST');
    expect(err['completed']).toHaveLength(5);
    expect((err['failed'] as Record<string, unknown>)['item']).toBe('create variable approver');
    expect(err['notAttempted']).toHaveLength(12);
    expect(typeof err['sysId']).toBe('string');

    // Re-running picks up where it stopped.
    const r = await e.call('catalog_item_build', fullDefinition());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const counts = r.data['counts'] as Record<string, Record<string, number>>;
    expect(counts['variable']?.['create']).toBe(6);
    expect(store.rows('sc_cat_item')).toHaveLength(1);
  });
});

describe('catalog_variable_set_build', () => {
  it('builds a single-row set and its variables', async () => {
    const store = catalogStore();
    const e = await start(store);
    const r = await e.call('catalog_variable_set_build', {
      set: { internalName: 'shipping', title: 'Shipping', kind: 'single_row' },
      sections: [{ name: 'ship' }],
      variables: [
        { name: 'address', question: 'Address', type: 'Multi Line Text', section: 'ship' },
      ],
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const set = store.rows('item_option_new_set').find((s) => s['internal_name'] === 'shipping');
    expect(set).toMatchObject({ title: 'Shipping', type: 'one_to_one' });
    const vars = store.find('item_option_new', `variable_set=${set?.['sys_id']}^ORDERBYorder`);
    expect(vars.map((v) => v['name'])).toEqual(['ship', 'address', 'ship_end']);
    expect(vars.every((v) => (v['cat_item'] ?? '') === '')).toBe(true);
  });

  it('refuses sections on a multi-row set', async () => {
    const e = await start(catalogStore());
    const err = await e.error('catalog_variable_set_build', {
      set: { internalName: 'rows', title: 'Rows', kind: 'multi_row' },
      sections: [{ name: 'nope' }],
    });
    expect(err['code']).toBe('VALIDATION_ERROR');
    expect((err['problems'] as Array<{ path: string }>)[0]?.path).toBe('sections');
  });
});

describe('catalog_item_export', () => {
  it('returns the build shape, redacts masked defaults, and round-trips with no writes', async () => {
    const store = catalogStore();
    const e = await start(store);
    await e.call('catalog_item_build', fullDefinition());
    const r = await e.call('catalog_item_export', {
      id: 'Synthetic laptop',
      catalog: 'Service Catalog',
    });
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    const def = r.data['definition'] as Record<string, unknown>;
    expect(def['item']).toMatchObject({
      name: 'Synthetic laptop',
      catalogs: ['Service Catalog'],
      categories: ['Hardware'],
      flow: 'Fulfil laptop',
      availableFor: ['Everyone'],
    });
    expect(def['sections']).toEqual([
      { name: 'who', title: 'Who is it for', showTitle: true, layout: '1 Column Wide' },
      { name: 'what', title: 'What', layout: '2 Columns Wide, one side, then the other' },
    ]);
    const vars = def['variables'] as Array<Record<string, unknown>>;
    expect(vars.map((v) => [v['name'], v['section'], v['column'] ?? 1])).toEqual([
      ['requested_for', 'who', 1],
      ['approver', 'who', 1],
      ['watchers', 'who', 1],
      ['model', 'what', 1],
      ['office', 'what', 1],
      ['notes', 'what', 2],
      ['pin', null, 1],
    ]);
    expect(vars[1]?.['reference']).toEqual({ table: 'sys_user', qualifierScript: ADVANCED });
    expect(vars[1]?.['defaultValue']).toBe(DEFAULT_SCRIPT);
    expect(vars[2]?.['reference']).toEqual({ table: 'sys_user', dynamicFilter: 'Me' });
    expect(vars[3]?.['choices']).toEqual([
      { label: 'Small', value: 'Small', order: 100 },
      { label: 'Large', value: 'large', order: 200, price: 200 },
    ]);
    expect(vars[6]?.['defaultValue']).toBe('[redacted]');
    expect(def['variableSets']).toEqual(['contact_set']);
    expect(r.data['notExpressible']).toEqual([]);

    const before = e.writes().length;
    const again = { ...def, variables: vars.filter((v) => v['name'] !== 'pin') };
    const rebuilt = await e.call('catalog_item_build', again);
    expect(rebuilt.isError, JSON.stringify(rebuilt.data)).toBe(false);
    expect(e.writes().length).toBe(before);
  });

  it('lists what the shape cannot hold, and answers NOT_FOUND for an unknown item', async () => {
    const itemId = 'b'.repeat(32);
    const store = catalogStore({
      sc_cat_item: [
        {
          sys_id: itemId,
          name: 'Odd',
          sc_catalogs: CATALOG_ID,
          sys_class_name: 'sc_cat_item',
          active: 'true',
        },
      ],
      item_option_new: [
        { sys_id: 'd'.repeat(32), cat_item: itemId, name: 'weird', type: '999', order: '100' },
        {
          sys_id: 'f'.repeat(32),
          cat_item: itemId,
          name: 'stray_end',
          type: TYPE.end,
          order: '200',
        },
      ],
    });
    const e = await start(store);
    const r = await e.call('catalog_item_export', { id: itemId });
    expect(r.data['notExpressible']).toEqual([
      'nested or unbalanced container stray_end',
      'variable weird: unknown type 999',
    ]);
    const missing = await e.error('catalog_item_export', { id: 'Nothing here' });
    expect(missing['code']).toBe('NOT_FOUND');
  });
});

describe('confirmation on production (SPEC §6.5)', () => {
  it('confirms every build once, removals included, with one token', async () => {
    const store = catalogStore();
    const e = await start(store, {
      environment: 'production',
      productionAllowTiers: ['elevated'],
      allowProductionElevated: true,
    });
    const first = await e.call('catalog_item_build', fullDefinition());
    expect(first.data['status']).toBe('confirmation_required');
    const built = await e.call('catalog_item_build', {
      ...fullDefinition(),
      confirmToken: first.data['confirmToken'],
    });
    expect(built.isError, JSON.stringify(built.data)).toBe(false);

    const args = {
      item: { name: 'Synthetic laptop', catalogs: ['Service Catalog'] },
      remove: { variables: ['pin'] },
    };
    const ask = await e.call('catalog_item_build', args);
    expect(ask.data['status']).toBe('confirmation_required');
    const summary = JSON.stringify(ask.data['summary']);
    expect(summary).toContain('remove variables: 1');
    const done = await e.call('catalog_item_build', {
      ...args,
      confirmToken: ask.data['confirmToken'],
    });
    expect(done.isError, JSON.stringify(done.data)).toBe(false);
    expect(store.rows('item_option_new').some((v) => v['name'] === 'pin')).toBe(false);
  });
});

describe('variable sets: re-run, export and attach', () => {
  it('updates only what changed, exports the set, and an item can attach it', async () => {
    const store = catalogStore();
    const e = await start(store);
    const def = {
      set: { internalName: 'shipping', title: 'Shipping', kind: 'single_row' },
      variables: [
        { name: 'address', question: 'Address', type: 'Multi Line Text' },
        { name: 'speed', question: 'Speed', type: 'Multiple Choice', choices: [{ label: 'Fast' }] },
      ],
    };
    expect((await e.call('catalog_variable_set_build', def)).isError).toBe(false);
    const before = e.writes().length;
    const changed = await e.call('catalog_variable_set_build', {
      ...def,
      set: { ...def.set, title: 'Shipping details' },
    });
    expect(changed.isError, JSON.stringify(changed.data)).toBe(false);
    expect(
      e
        .writes()
        .slice(before)
        .map((w) => body(w.body)),
    ).toEqual([{ title: 'Shipping details' }]);

    const exported = await e.call('catalog_item_export', { kind: 'variable_set', id: 'shipping' });
    const out = exported.data['definition'] as Record<string, unknown>;
    expect(out['set']).toMatchObject({
      internalName: 'shipping',
      title: 'Shipping details',
      kind: 'single_row',
    });
    expect((out['variables'] as unknown[]).length).toBe(2);
    const n = e.writes().length;
    expect((await e.call('catalog_variable_set_build', out)).isError).toBe(false);
    expect(e.writes().length).toBe(n);

    const missing = await e.error('catalog_variable_set_build', {
      set: { id: '9'.repeat(32), internalName: 'x', title: 'X', kind: 'single_row' },
    });
    expect((missing['problems'] as Array<{ path: string }>)[0]?.path).toBe('set.id');
    const bad = await e.error('catalog_variable_set_build', {
      ...def,
      remove: { variableSets: ['contact_set'] },
    });
    expect(bad['code']).toBe('VALIDATION_ERROR');
  });
});

describe('link rows the platform adds itself', () => {
  it('skips the category row when setting the item category already created it', async () => {
    const store = catalogStore();
    const e = await start(store);
    const inner = store.handler();
    e.on((req) => {
      const path = req.url.pathname;
      if (req.method === 'POST' && path === '/api/now/table/sc_cat_item') {
        const r = inner(req);
        const item = store.rows('sc_cat_item').at(-1) ?? {};
        if (item['category'] !== undefined && item['category'] !== '') {
          store.insert('sc_cat_item_category', {
            sc_cat_item: item['sys_id'] ?? '',
            sc_category: item['category'],
          });
        }
        return r;
      }
      if (req.method === 'POST' && path === '/api/now/table/sc_cat_item_category') {
        // Like the platform's business rule: a duplicate is refused.
        return reply({ error: { message: 'Operation Failed', detail: 'aborted' } }, 403);
      }
      return undefined;
    });
    const r = await e.call('catalog_item_build', fullDefinition());
    expect(r.isError, JSON.stringify(r.data)).toBe(false);
    expect(store.rows('sc_cat_item_category')).toHaveLength(1);
    expect(e.writes().some((w) => w.url.pathname.endsWith('/sc_cat_item_category'))).toBe(false);
  });
});
