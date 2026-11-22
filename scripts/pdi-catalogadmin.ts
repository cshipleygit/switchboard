/**
 * PDI check for M28 (SPEC §8.16, §8.13): the catalog authoring tools, called through the real
 * `dist/bin.js serve` over stdio.
 *
 *   npm run build && npm run pdi:catalogadmin            # reads only (export)
 *   npm run build && npm run pdi:catalogadmin -- --writes
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. Output lists counts, names of the test
 * records, codes and flags, no other record values.
 *
 * Reads: export an existing item that has containers, and an existing variable set.
 * With `--writes`: reuses (or creates) a `[switchboard-verify]` update set and makes it current;
 * builds a `[switchboard-verify]` variable set and an **inactive** `[switchboard-verify]` item
 * (two sections, one of them two-column, mixed variables, choices, simple and script
 * qualifiers, a script default, the set attached); re-runs it (expects no writes); adds one
 * variable with `after`; removes one (confirmed); exports and compares; dry-runs
 * `removeUnlisted`; counts the `sys_update_xml` rows per table in the test set; then deletes
 * every test record with `table_delete`. The update set is left as found (completed). The run
 * stops after the first authentication failure.
 *
 * M29 (`--m29 --writes`): builds the spreadsheet template's example item
 * (`scripts/catalog-template.ts`, renamed `[switchboard-verify] M29 …`, inactive, with a test
 * variable set attached): two sections (one two-column), ten mixed variables, choices, simple
 * and script qualifiers, script defaults, a list collector, a lookup, one UI policy and one
 * onChange client script. Then: re-run (no writes), change one question, add one variable with
 * `after`, remove one (confirmed), refuse removing a variable the policy uses, export and compare,
 * and dry-run `removeUnlisted`. `--keep` stops before clean-up so the owner can open the form;
 * `--m29 --cleanup-only` deletes the test records afterwards (state in build/, no secrets).
 */
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { EXAMPLE, rowsToDefinition } from './catalog-template.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const M29 = process.argv.includes('--m29');
const MARK = M29 ? '[switchboard-verify] M29' : '[switchboard-verify] M28';
const SET_PREFIX = M29 ? 'switchboard_verify_m29_' : 'switchboard_verify_m28_';
const CLEANUP_ONLY = process.argv.includes('--cleanup-only');
const KEEP = process.argv.includes('--keep');
const WRITES = process.argv.includes('--writes') || CLEANUP_ONLY;
const STATE_FILE = 'build/pdi-catalogadmin-m29.state.json';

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
      problems: error['problems'] ?? null,
      failed: error['failed'] ?? null,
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

async function readChecks(): Promise<void> {
  // An item with a container start (type 19 on the PDI, per the probe).
  const withSections = await call('table_query', {
    table: 'item_option_new',
    query: 'type=19^cat_itemISNOTEMPTY^cat_item.active=true^cat_item.sys_class_name=sc_cat_item',
    fields: ['cat_item'],
    limit: 1,
  });
  const itemId = raw(list(withSections.data['records'])[0]?.['cat_item']);
  if (itemId !== '') {
    const ex = await call('catalog_item_export', { id: itemId });
    const def = obj(ex.data['definition']);
    const vars = list(def['variables']);
    out('export existing item', {
      ok: ex.ok,
      sections: list(def['sections']).length,
      variables: vars.length,
      inSections: vars.filter((v) => typeof v['section'] === 'string').length,
      column2: vars.filter((v) => v['column'] === 2).length,
      withChoices: vars.filter((v) => Array.isArray(v['choices'])).length,
      withReference: vars.filter((v) => v['reference'] !== undefined).length,
      variableSets: list(def['variableSets']).length,
      notExpressible: ex.data['notExpressible'] ?? null,
      truncated: ex.data['truncated'] ?? null,
    });
  }
  const set = await call('table_query', {
    table: 'item_option_new_set',
    query: 'type=one_to_many',
    fields: ['sys_id'],
    limit: 1,
  });
  const setId = raw(list(set.data['records'])[0]?.['sys_id']);
  if (setId !== '') {
    const ex = await call('catalog_item_export', { kind: 'variable_set', id: setId });
    const def = obj(ex.data['definition']);
    out('export existing multi-row set', {
      ok: ex.ok,
      kind: obj(def['set'])['kind'] ?? null,
      variables: list(def['variables']).length,
      notExpressible: ex.data['notExpressible'] ?? null,
    });
  }
  const missing = await call('catalog_item_export', { id: `${MARK} no such item` });
  out('export unknown item', { code: missing.code ?? 'OK?' });
}

const created: {
  set?: string;
  setWasComplete?: boolean;
  setIsNew?: boolean;
  noPrefsBefore?: boolean;
  itemId?: string;
  varSetId?: string;
} = {};

async function writeChecks(): Promise<void> {
  const stamp = new Date()
    .toISOString()
    .replace(/[^0-9]/g, '')
    .slice(0, 14);
  const before = await call('update_set_current_get');
  created.noPrefsBefore =
    before.data['updateSet'] === null && list(before.data['byScope']).length === 0;

  // Reuse a leftover test update set (the API user cannot delete update sets).
  const found = await call('table_query', {
    table: 'sys_update_set',
    query: `nameSTARTSWITH[switchboard-verify]^application=global^ORDERBYDESCsys_created_on`,
    fields: ['sys_id', 'state'],
    limit: 5,
  });
  const usable = list(found.data['records']).find((r) =>
    ['in progress', 'complete'].includes(raw(r['state'])),
  );
  if (usable !== undefined) {
    created.set = raw(usable['sys_id']);
    created.setWasComplete = raw(usable['state']) === 'complete';
    if (created.setWasComplete) {
      const reopen = await call('table_update', {
        table: 'sys_update_set',
        sysId: created.set,
        fields: { state: 'in progress' },
      });
      out('reopen leftover update set', { ok: reopen.ok });
      if (!reopen.ok) return;
    }
    out('update set', { reused: true, wasComplete: created.setWasComplete });
  } else {
    const create = await call('update_set_create', {
      name: `${MARK} ${stamp}`,
      description: `${MARK} created by scripts/pdi-catalogadmin.ts; safe to delete`,
    });
    created.set = str(obj(create.data['updateSet'])['sysId']);
    created.setIsNew = true;
    out('update set', { reused: false, ok: create.ok });
  }
  if (created.set === undefined || created.set === '') return;
  const xmlBefore = await call('table_query', {
    table: 'sys_update_xml',
    query: `update_set=${created.set}`,
    fields: ['sys_id'],
    limit: 1,
  });
  const xmlCountBefore = Number(xmlBefore.data['total'] ?? xmlBefore.data['count'] ?? 0);

  // The variable set, built through updateSetId (switches the current set first).
  const setName = `${SET_PREFIX}${stamp}`;
  const setDef = {
    set: { internalName: setName, title: `${MARK} contact set`, kind: 'single_row' },
    variables: [
      { name: 'sv_contact_phone', question: 'Contact phone', type: 'Single Line Text' },
      { name: 'sv_contact_hours', question: 'Best time to call', type: 'Single Line Text' },
    ],
    updateSetId: created.set,
  };
  const setBuild = await call('catalog_variable_set_build', setDef);
  created.varSetId = str(setBuild.data['sysId']);
  out('catalog_variable_set_build create', {
    ok: setBuild.ok,
    counts: setBuild.data['counts'] ?? null,
    landedInTestSet: str(obj(setBuild.data['updateSet'])['sysId']) === created.set,
    switched: setBuild.data['updateSetSwitched'] !== undefined,
    landingUnconfirmed: setBuild.data['landingUnconfirmed'] ?? null,
  });
  if (!setBuild.ok) return;
  if (M29) {
    await m29Item(stamp, setName, xmlCountBefore);
    return;
  }

  const catalogs = await call('table_query', {
    table: 'sc_catalog',
    query: 'title=Service Catalog',
    fields: ['sys_id'],
    limit: 1,
  });
  const catalogId = raw(list(catalogs.data['records'])[0]?.['sys_id']);
  const category = await call('table_query', {
    table: 'sc_category',
    query: `sc_catalog=${catalogId}^active=true^ORDERBYtitle`,
    fields: ['sys_id'],
    limit: 1,
  });
  const categoryId = raw(list(category.data['records'])[0]?.['sys_id']);
  const itemName = `${MARK} ${stamp}`;
  const itemDef = (): Record<string, unknown> => ({
    item: {
      name: itemName,
      catalogs: ['Service Catalog'],
      ...(categoryId === '' ? {} : { categories: [categoryId] }),
      shortDescription: `${MARK} PDI check, safe to delete`,
      active: false,
    },
    sections: [
      { name: 'sv_who', title: 'Who', showTitle: true },
      { name: 'sv_what', title: 'What', layout: '2 Columns Wide, one side, then the other' },
    ],
    variables: [
      {
        name: 'sv_requested_for',
        question: 'Requested for',
        type: 'Reference',
        section: 'sv_who',
        reference: { table: 'sys_user', qualifier: 'active=true' },
        defaultValue: 'javascript:gs.getUserID()',
      },
      {
        name: 'sv_manager',
        question: 'Manager',
        type: 'Reference',
        reference: {
          table: 'sys_user',
          qualifierScript: 'javascript:"active=true^sys_id!=" + gs.getUserID()',
        },
      },
      {
        name: 'sv_size',
        question: 'Size',
        type: 'Select Box',
        section: 'sv_what',
        choices: [
          { label: 'Small', value: 'small' },
          { label: 'Large', value: 'large', price: 5 },
        ],
      },
      { name: 'sv_urgent', question: 'Urgent?', type: 'Yes / No' },
      { name: 'sv_notes', question: 'Notes', type: 'Multi Line Text', column: 2 },
      { name: 'sv_old', question: 'To be removed', type: 'Single Line Text', section: null },
    ],
    variableSets: [setName],
  });

  const dry = await call('catalog_item_build', { ...itemDef(), dryRun: true });
  out('catalog_item_build dryRun', {
    ok: dry.ok,
    writes: dry.data['writes'] ?? null,
    updateSetIsTestSet: str(obj(dry.data['updateSet'])['sysId']) === created.set,
  });
  const build = await call('catalog_item_build', itemDef());
  created.itemId = str(build.data['sysId']);
  out('catalog_item_build create', {
    ok: build.ok,
    created: build.data['created'] ?? null,
    writes: build.data['writes'] ?? null,
    counts: build.data['counts'] ?? null,
    landedInTestSet: str(obj(build.data['updateSet'])['sysId']) === created.set,
    landingUnconfirmed: build.data['landingUnconfirmed'] ?? null,
  });
  if (!build.ok) return;

  const rerun = await call('catalog_item_build', itemDef());
  out('catalog_item_build re-run', {
    ok: rerun.ok,
    created: rerun.data['created'] ?? null,
    writes: rerun.data['writes'] ?? null,
    changed: rerun.data['changed'] ?? null,
  });

  const add = await call('catalog_item_build', {
    item: { name: itemName, catalogs: ['Service Catalog'] },
    variables: [
      { name: 'sv_phone', question: 'Phone', type: 'Single Line Text', after: 'sv_requested_for' },
    ],
  });
  out('catalog_item_build add one with after', {
    ok: add.ok,
    writes: add.data['writes'] ?? null,
    changed: add.data['changed'] ?? null,
    reordered: add.data['reordered'] ?? null,
  });

  const removeArgs = {
    item: { name: itemName, catalogs: ['Service Catalog'] },
    remove: { variables: ['sv_old'], choices: [{ variable: 'sv_size', values: ['large'] }] },
  };
  const ask = await call('catalog_item_build', removeArgs);
  out('catalog_item_build remove asks', { status: ask.data['status'] ?? null });
  const removed = await call('catalog_item_build', {
    ...removeArgs,
    confirmToken: ask.data['confirmToken'],
  });
  out('catalog_item_build remove', {
    ok: removed.ok,
    writes: removed.data['writes'] ?? null,
    changed: removed.data['changed'] ?? null,
  });

  const ex = await call('catalog_item_export', { id: created.itemId });
  const def = obj(ex.data['definition']);
  const vars = list(def['variables']);
  out('catalog_item_export of the test item', {
    ok: ex.ok,
    sections: list(def['sections']).map((s) => [s['name'], s['layout']]),
    variables: vars.map(
      (v) => `${str(v['name'])}:${str(v['section'] ?? '-')}:${String(v['column'] ?? 1)}`,
    ),
    choices: list(vars.find((v) => v['name'] === 'sv_size')?.['choices']).map((c) => c['value']),
    managerQualifierIsScript:
      typeof obj(vars.find((v) => v['name'] === 'sv_manager')?.['reference'])['qualifierScript'] ===
      'string',
    requestedForDefault: str(vars.find((v) => v['name'] === 'sv_requested_for')?.['defaultValue']),
    variableSets: def['variableSets'] ?? null,
    notExpressible: ex.data['notExpressible'] ?? null,
  });
  const roundTrip = await call('catalog_item_build', { ...def, dryRun: true });
  const plan = obj(roundTrip.data['plan']);
  out('build from the export (dry run)', {
    ok: roundTrip.ok,
    writes: roundTrip.data['writes'] ?? null,
    variableUpdates: obj(plan['variable'])['update'] ?? null,
  });

  const unlisted = await call('catalog_item_build', {
    ...itemDef(),
    variables: list(itemDef()['variables']).filter((v) => v['name'] !== 'sv_notes'),
    removeUnlisted: true,
    dryRun: true,
  });
  const up = obj(unlisted.data['plan']);
  out('removeUnlisted dry run', {
    ok: unlisted.ok,
    removeVariables: obj(up['variable'])['remove'] ?? null,
    removeSets: obj(up['variableSet'])['remove'] ?? null,
  });

  // Where every record type landed.
  const tables = [
    'sc_cat_item',
    'sc_cat_item_category',
    'item_option_new',
    'question_choice',
    'item_option_new_set',
    'io_set_item',
  ];
  const landed: Record<string, unknown> = {};
  for (const t of tables) {
    const rows = await call('table_query', {
      table: 'sys_update_xml',
      query: `update_set=${created.set}^nameSTARTSWITH${t}_^sys_created_on>=javascript:gs.minutesAgoStart(30)`,
      fields: ['sys_id', 'action'],
      limit: 200,
    });
    landed[t] = rows.data['count'] ?? null;
  }
  out('sys_update_xml rows in the test set, by table (last 30 min)', {
    ...landed,
    before: xmlCountBefore,
  });
}

/** The M29 scenario: the template's example item, built, changed, exported and compared. */
async function m29Item(stamp: string, setName: string, xmlCountBefore: number): Promise<void> {
  const itemName = `${MARK} ${stamp}`;
  const base = rowsToDefinition(EXAMPLE);
  const full = (): Record<string, unknown> => ({
    ...base,
    item: {
      ...obj(base['item']),
      name: itemName,
      shortDescription: `${MARK} PDI check (template example), safe to delete`,
      active: false,
    },
    variableSets: [setName],
  });
  // What builds can create: the sheet without its UI policy and onChange script (those are made
  // in the UI; PLAN.md Platform facts), plus an onLoad script.
  const onLoad = {
    name: 'Set defaults',
    type: 'onLoad',
    script: "function onLoad() {\n  g_form.setValue('memory', '16');\n}",
    uiType: 'all',
  };
  const def = (): Record<string, unknown> => {
    const d = full();
    delete d['uiPolicies'];
    d['clientScripts'] = [onLoad];
    return d;
  };
  const itemRef = { name: itemName, catalogs: ['Service Catalog'] };
  out('template example', {
    sections: list(full()['sections']).length,
    variables: list(full()['variables']).map((v) => `${str(v['name'])}:${str(v['type'])}`),
    uiPolicies: list(full()['uiPolicies']).length,
    clientScripts: list(full()['clientScripts']).length,
  });

  const refusedFull = await call('catalog_item_build', { ...full(), dryRun: true });
  out('dry run of the full sheet (UI policy and onChange script refused)', {
    code: refusedFull.code ?? 'OK?',
    problems: list(refusedFull.data['problems']).map(
      (p) => `${str(p['path'])}: ${str(p['message']).slice(0, 50)}`,
    ),
  });
  const dry = await call('catalog_item_build', { ...def(), dryRun: true });
  out('dry run', {
    ok: dry.ok,
    writes: dry.data['writes'] ?? null,
    counts: dry.data['counts'] ?? null,
    updateSetIsTestSet: str(obj(dry.data['updateSet'])['sysId']) === created.set,
  });
  if (!dry.ok) return;
  const build = await call('catalog_item_build', def());
  created.itemId = str(build.data['sysId']);
  out('build', {
    ok: build.ok,
    created: build.data['created'] ?? null,
    writes: build.data['writes'] ?? null,
    counts: build.data['counts'] ?? null,
    landedInTestSet: str(obj(build.data['updateSet'])['sysId']) === created.set,
    landingUnconfirmed: build.data['landingUnconfirmed'] ?? null,
  });
  if (!build.ok) return;
  const cs = await call('table_query', {
    table: 'catalog_script_client',
    query: `cat_item=${created.itemId}`,
    fields: ['type', 'cat_variable', 'ui_type', 'applies_to', 'active', 'cat_item'],
    displayValue: 'raw',
    limit: 5,
  });
  out(
    'stored client script',
    list(cs.data['records']).map((c) => ({
      type: raw(c['type']),
      catVariable: raw(c['cat_variable']),
      uiType: raw(c['ui_type']),
      appliesTo: raw(c['applies_to']),
      active: raw(c['active']),
      itemLinked: raw(c['cat_item']) === created.itemId,
    })),
  );

  const rerun = await call('catalog_item_build', def());
  out('re-run', {
    ok: rerun.ok,
    writes: rerun.data['writes'] ?? null,
    changed: rerun.data['changed'] ?? null,
  });

  // Change one question; add one; remove one.
  const change = await call('catalog_item_build', {
    item: itemRef,
    variables: [{ name: 'phone', question: 'Mobile number' }],
  });
  out('change one question', {
    ok: change.ok,
    writes: change.data['writes'] ?? null,
    changed: change.data['changed'] ?? null,
  });
  const add = await call('catalog_item_build', {
    item: itemRef,
    variables: [
      { name: 'cost_center', question: 'Cost center', type: 'Single Line Text', after: 'phone' },
    ],
  });
  out('add one with after', {
    ok: add.ok,
    writes: add.data['writes'] ?? null,
    changed: add.data['changed'] ?? null,
    reordered: add.data['reordered'] ?? null,
  });
  const removeArgs = { item: itemRef, remove: { variables: ['accept_terms'] } };
  const ask = await call('catalog_item_build', removeArgs);
  const removed = await call('catalog_item_build', {
    ...removeArgs,
    confirmToken: ask.data['confirmToken'],
  });
  out('remove one (confirmed)', {
    asked: ask.data['status'] ?? null,
    ok: removed.ok,
    writes: removed.data['writes'] ?? null,
    changed: removed.data['changed'] ?? null,
  });

  // Export and compare with what the definition now says.
  const want = def();
  want['variables'] = list(want['variables'])
    .filter((v) => v['name'] !== 'accept_terms')
    .flatMap((v) =>
      v['name'] !== 'phone'
        ? [v]
        : [
            { ...v, question: 'Mobile number' },
            {
              name: 'cost_center',
              question: 'Cost center',
              type: 'Single Line Text',
              section: 'requester',
            },
          ],
    );
  const ex = await call('catalog_item_export', { id: created.itemId });
  const got = obj(ex.data['definition']);
  const layout = (d: Record<string, unknown>) =>
    list(d['variables']).map(
      (v) => `${str(v['name'])}:${str(v['section'] ?? '-')}:${String(v['column'] ?? 1)}`,
    );
  const differences: string[] = [];
  if (JSON.stringify(layout(got)) !== JSON.stringify(layout(want))) {
    differences.push('variable order/sections/columns');
  }
  for (const w of list(want['variables'])) {
    const g = list(got['variables']).find((v) => v['name'] === w['name']);
    if (g === undefined) {
      differences.push(`missing ${str(w['name'])}`);
      continue;
    }
    for (const k of [
      'question',
      'type',
      'mandatory',
      'defaultValue',
      'reference',
      'lookup',
      'choices',
      'helpText',
      'exampleText',
    ]) {
      if (w[k] !== undefined && JSON.stringify(g[k]) !== JSON.stringify(w[k])) {
        differences.push(`${str(w['name'])}.${k}`);
      }
    }
  }
  const policyShape = (p: Record<string, unknown>) => ({
    name: p['name'],
    when: p['when'],
    actions: p['actions'],
    match: p['match'],
  });
  if (
    JSON.stringify(list(got['uiPolicies']).map(policyShape)) !==
    JSON.stringify(list(want['uiPolicies']).map(policyShape))
  ) {
    differences.push('uiPolicies');
  }
  if (JSON.stringify(got['clientScripts']) !== JSON.stringify(want['clientScripts'])) {
    differences.push('clientScripts');
  }
  const sectionShape = (d: Record<string, unknown>) =>
    list(d['sections']).map((x) => [x['name'], x['title'], x['layout'] ?? '1 Column Wide']);
  if (JSON.stringify(sectionShape(got)) !== JSON.stringify(sectionShape(want))) {
    differences.push('sections');
  }
  out('export compared with the definition', {
    ok: ex.ok,
    variables: layout(got),
    variableSets: got['variableSets'] ?? null,
    differences,
    notExpressible: ex.data['notExpressible'] ?? null,
  });
  const roundTrip = await call('catalog_item_build', { ...got, dryRun: true });
  out('build from the export (dry run)', {
    ok: roundTrip.ok,
    writes: roundTrip.data['writes'] ?? null,
    updates: Object.fromEntries(
      Object.entries(obj(roundTrip.data['plan'])).map(([k, v]) => [k, obj(v)['update'] ?? null]),
    ),
  });

  const unlisted = await call('catalog_item_build', {
    ...want,
    variables: list(want['variables']).filter((v) => v['name'] !== 'needed_by'),
    clientScripts: [],
    removeUnlisted: true,
    dryRun: true,
  });
  out('removeUnlisted dry run', {
    ok: unlisted.ok,
    remove: Object.fromEntries(
      Object.entries(obj(unlisted.data['plan'])).map(([k, v]) => [k, obj(v)['remove'] ?? null]),
    ),
  });

  const landed: Record<string, unknown> = {};
  for (const t of [
    'sc_cat_item',
    'sc_cat_item_category',
    'item_option_new',
    'question_choice',
    'item_option_new_set',
    'io_set_item',
    'catalog_ui_policy',
    'catalog_ui_policy_action',
    'catalog_script_client',
  ]) {
    const rows = await call('table_query', {
      table: 'sys_update_xml',
      query: `update_set=${created.set}^nameSTARTSWITH${t}_^sys_created_on>=javascript:gs.minutesAgoStart(30)`,
      fields: ['sys_id'],
      limit: 200,
    });
    landed[t] = rows.data['count'] ?? null;
  }
  out('sys_update_xml rows in the test set, by table (last 30 min)', {
    ...landed,
    before: xmlCountBefore,
  });
  await uiMadeCheck();
}

/**
 * UI-made UI policies and onChange scripts (builds can update them, not create them): on an
 * existing active item that has some, a dry-run build from its export must plan no writes, and
 * one changed action flag must plan exactly one action update. Dry runs only: nothing is written.
 */
async function uiMadeCheck(): Promise<void> {
  const pols = await call('table_query', {
    table: 'catalog_ui_policy',
    query:
      'active=true^catalog_itemISNOTEMPTY^catalog_item.active=true^catalog_item.sys_class_name=sc_cat_item',
    fields: ['catalog_item'],
    displayValue: 'raw',
    limit: 40,
  });
  const ids = [...new Set(list(pols.data['records']).map((r) => raw(r['catalog_item'])))].filter(
    (id) => /^[0-9a-f]{32}$/.test(id),
  );
  for (const id of ids.slice(0, 12)) {
    const ex = await call('catalog_item_export', { id });
    const d = obj(ex.data['definition']);
    const policies = list(d['uiPolicies']);
    if (!ex.ok || policies.length === 0) continue;
    const same = await call('catalog_item_build', { ...d, dryRun: true });
    const updates = (r: Outcome) =>
      Object.fromEntries(
        Object.entries(obj(r.data['plan']))
          .map(([k, v]) => [k, list(obj(v)['update']).length] as const)
          .filter(([, n]) => n > 0),
      );
    out('UI-made item: dry-run build from its export', {
      ok: same.ok,
      code: same.code ?? null,
      problems: list(same.data['problems'])
        .map((p) => str(p['message']).slice(0, 80))
        .slice(0, 5),
      writes: same.data['writes'] ?? null,
      updates: updates(same),
      policies: policies.length,
      actions: policies.reduce((n, p) => n + list(p['actions']).length, 0),
      onChangeScripts: list(d['clientScripts']).filter((c) => c['type'] === 'onChange').length,
      notExpressible: list(ex.data['notExpressible']).length,
    });
    if (!same.ok) continue;
    const changed = JSON.parse(JSON.stringify(d)) as Record<string, unknown>;
    const action = list(list(changed['uiPolicies'])[0]?.['actions'])[0];
    if (action === undefined) return;
    action['visible'] = action['visible'] === false;
    const flip = await call('catalog_item_build', { ...changed, dryRun: true });
    out('UI-made item: one action flag changed (dry run)', {
      ok: flip.ok,
      code: flip.code ?? null,
      writes: flip.data['writes'] ?? null,
      updates: updates(flip),
    });
    return;
  }
  out('UI-made item check', 'no active item with an exportable UI policy among the first 12');
}

/**
 * Deletes test rows only. The query narrows the search, but every row returned is checked in
 * code against `allowed` (field → permitted raw values) before anything is deleted: the Table
 * API silently drops conditions on unknown fields, so a query alone can match far more than
 * meant. One row outside `allowed`, or more rows than `max`, aborts the whole delete.
 */
async function deleteWhere(
  table: string,
  query: string,
  allowed: Record<string, readonly string[]>,
  max: number,
): Promise<number> {
  const fields = ['sys_id', ...Object.keys(allowed)];
  const rows = await call('table_query', {
    table,
    query,
    fields,
    limit: max + 1,
    displayValue: 'raw',
  });
  const records = list(rows.data['records']);
  const stray = records.filter((r) =>
    Object.entries(allowed).some(([f, values]) => !values.includes(raw(r[f]))),
  );
  if (!rows.ok || stray.length > 0 || records.length > max) {
    out(`cleanup ${table} ABORTED (nothing deleted)`, {
      ok: rows.ok,
      returned: records.length,
      max,
      notTestRows: stray.length,
    });
    return 0;
  }
  let n = 0;
  for (const r of records) {
    const d = await confirmed('table_delete', { table, sysId: raw(r['sys_id']) });
    if (d.ok) n++;
  }
  return n;
}

async function idsWhere(
  table: string,
  query: string,
  check: (r: Record<string, unknown>) => boolean,
  fields: string[],
): Promise<string[]> {
  const rows = await call('table_query', {
    table,
    query,
    fields: ['sys_id', ...fields],
    limit: 50,
    displayValue: 'raw',
  });
  return list(rows.data['records'])
    .filter(check)
    .map((r) => raw(r['sys_id']))
    .filter((id) => /^[0-9a-f]{32}$/.test(id));
}

async function cleanup(): Promise<void> {
  if (!WRITES) return;
  if (CLEANUP_ONLY && existsSync(STATE_FILE)) {
    Object.assign(created, JSON.parse(readFileSync(STATE_FILE, 'utf8')) as typeof created);
  }
  const itemIds = await idsWhere(
    'sc_cat_item',
    `nameSTARTSWITH${MARK}`,
    (r) => raw(r['name']).startsWith(MARK),
    ['name'],
  );
  const setIds = await idsWhere(
    'item_option_new_set',
    `internal_nameSTARTSWITH${SET_PREFIX}`,
    (r) => raw(r['internal_name']).startsWith(SET_PREFIX),
    ['internal_name'],
  );
  const removed: Record<string, number> = {};
  const none = '0'.repeat(32);
  // UI policies (actions first) and client scripts of the test item and set.
  for (const [parents, policyField, scriptField] of [
    [itemIds, 'catalog_item', 'cat_item'],
    [setIds, 'variable_set', 'variable_set'],
  ] as const) {
    if (parents.length === 0) continue;
    const policyIds = await idsWhere(
      'catalog_ui_policy',
      `${policyField}IN${parents.join(',')}`,
      (r) => parents.includes(raw(r[policyField])),
      [policyField],
    );
    if (policyIds.length > 0) {
      removed[`catalog_ui_policy_action (${policyField})`] = await deleteWhere(
        'catalog_ui_policy_action',
        `ui_policyIN${policyIds.join(',')}`,
        { ui_policy: policyIds },
        20,
      );
    }
    // Actions the platform left without a ui_policy (its field ACL drops that value on
    // Table API writes; PLAN.md Platform facts) are found by their item or set link.
    removed[`catalog_ui_policy_action (${policyField}, unlinked)`] = await deleteWhere(
      'catalog_ui_policy_action',
      `${policyField}IN${parents.join(',')}^ui_policyISEMPTY`,
      { [policyField]: parents, ui_policy: [''] },
      20,
    );
    if (policyIds.length > 0) {
      removed[`catalog_ui_policy (${policyField})`] = await deleteWhere(
        'catalog_ui_policy',
        `sys_idIN${policyIds.join(',')}`,
        { sys_id: policyIds, [policyField]: parents },
        5,
      );
    }
    removed[`catalog_script_client (${scriptField})`] = await deleteWhere(
      'catalog_script_client',
      `${scriptField}IN${parents.join(',')}`,
      { [scriptField]: parents },
      5,
    );
  }
  const varIds = [
    ...(await idsWhere(
      'item_option_new',
      `cat_itemIN${itemIds.join(',') || none}`,
      (r) => itemIds.includes(raw(r['cat_item'])),
      ['cat_item'],
    )),
    ...(await idsWhere(
      'item_option_new',
      `variable_setIN${setIds.join(',') || none}`,
      (r) => setIds.includes(raw(r['variable_set'])),
      ['variable_set'],
    )),
  ];
  if (varIds.length > 0) {
    removed['question_choice'] = await deleteWhere(
      'question_choice',
      `questionIN${varIds.join(',')}`,
      { question: varIds },
      20,
    );
    removed['item_option_new'] = await deleteWhere(
      'item_option_new',
      `sys_idIN${varIds.join(',')}`,
      { sys_id: varIds },
      40,
    );
  }
  if (itemIds.length > 0) {
    for (const t of [
      'io_set_item',
      'sc_cat_item_category',
      'sc_cat_item_user_criteria_mtom',
      'sc_cat_item_user_criteria_no_mtom',
    ]) {
      removed[t] = await deleteWhere(
        t,
        `sc_cat_itemIN${itemIds.join(',')}`,
        { sc_cat_item: itemIds },
        5,
      );
    }
    removed['sc_cat_item'] = await deleteWhere(
      'sc_cat_item',
      `sys_idIN${itemIds.join(',')}`,
      { sys_id: itemIds },
      3,
    );
  }
  if (setIds.length > 0) {
    removed['item_option_new_set'] = await deleteWhere(
      'item_option_new_set',
      `sys_idIN${setIds.join(',')}`,
      { sys_id: setIds },
      3,
    );
  }
  out('cleanup deleted', removed);

  if (created.set !== undefined && created.set !== '') {
    const c = await call('update_set_complete', { id: created.set });
    out('complete test update set', { ok: c.ok, state: c.data['state'] ?? null });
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
  const left = await call('table_query', {
    table: 'sc_cat_item',
    query: `nameSTARTSWITH${MARK}`,
    fields: ['sys_id'],
    limit: 5,
  });
  const leftSets = await call('table_query', {
    table: 'item_option_new_set',
    query: `internal_nameSTARTSWITH${SET_PREFIX}`,
    fields: ['sys_id'],
    limit: 5,
  });
  const leftVars = await call('table_query', {
    table: 'item_option_new',
    query: 'nameSTARTSWITHsv_',
    fields: ['sys_id'],
    limit: 50,
  });
  out('leftovers', {
    items: left.data['count'],
    sets: leftSets.data['count'],
    variablesNamedSv: leftVars.data['count'],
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
      SWITCHBOARD_TIERS: WRITES ? 'write,elevated' : '',
    },
    stderr: 'pipe',
  });
  const serverLog: string[] = [];
  transport.stderr?.on('data', (chunk: Buffer) => serverLog.push(chunk.toString('utf8')));
  client = new Client(
    { name: 'pdi-catalogadmin', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  const names = (await client.listTools()).tools.map((t) => t.name);
  out(
    'tools',
    names.filter((n) => n.startsWith('catalog_item_') || n === 'catalog_variable_set_build'),
  );
  try {
    if (!CLEANUP_ONLY) {
      await readChecks();
      if (WRITES) await writeChecks();
    }
  } finally {
    try {
      if (KEEP && !CLEANUP_ONLY) {
        writeFileSync(STATE_FILE, JSON.stringify(created));
        out('kept for the owner (run --m29 --cleanup-only afterwards)', {
          itemId: created.itemId ?? null,
          state: STATE_FILE,
        });
      } else await cleanup();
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
      `pdi-catalogadmin stopped: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exitCode = 1;
  },
);
