/**
 * The catalog spreadsheet template (SPEC §17, for §8.16): one source for the workbook
 * (`docs/catalog-template/catalog-template.xlsx`), the CSVs (one per tab) and the README, so
 * they never drift. `rowsToDefinition` is the column → definition mapping the README describes;
 * the unit tests build the example through it, and the M29 PDI check uses it too.
 *
 *   npm run docs:catalog-template
 *
 * The variable type labels are the ones confirmed on the PDI (PLAN.md Platform facts); another
 * instance may name them differently, and a dry run reports any label it doesn't know.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

export type TabName =
  'item' | 'sections' | 'variables' | 'choices' | 'ui_policies' | 'client_scripts';

export type ListName =
  | 'types'
  | 'yes_no'
  | 'column'
  | 'layouts'
  | 'operators'
  | 'match'
  | 'policy_row'
  | 'script_types'
  | 'ui_types';

export interface Column {
  readonly header: string;
  /** The definition field it fills, as the README shows it. */
  readonly field: string;
  readonly help: string;
  readonly list?: ListName;
  readonly width?: number;
}

export interface Tab {
  readonly name: TabName;
  readonly purpose: string;
  readonly columns: readonly Column[];
}

export type Row = Readonly<Record<string, string>>;
export type Sheets = Readonly<Record<TabName, readonly Row[]>>;

/** Variable type labels on the PDI, containers left out (sections make those). */
export const TYPE_LABELS = [
  'Attachment',
  'Break',
  'CheckBox',
  'Custom',
  'Custom with Label',
  'Date',
  'Date/Time',
  'Duration',
  'Email',
  'HTML',
  'IP Address',
  'Label',
  'List Collector',
  'Lookup Multiple Choice',
  'Lookup Select Box',
  'Masked',
  'Multi Line Text',
  'Multiple Choice',
  'Numeric Scale',
  'Reference',
  'Requested For',
  'Rich Text Label',
  'Select Box',
  'Single Line Text',
  'UI Page',
  'URL',
  'Wide Single Line Text',
  'Yes / No',
] as const;

export const LISTS: Readonly<Record<ListName, readonly string[]>> = {
  types: TYPE_LABELS,
  yes_no: ['yes', 'no'],
  column: ['1', '2'],
  layouts: [
    '1 Column Wide',
    '2 Columns Wide, alternating sides',
    '2 Columns Wide, one side, then the other',
  ],
  operators: ['=', '!=', 'ISEMPTY', 'ISNOTEMPTY', 'LIKE', 'NOT LIKE', 'IN'],
  match: ['all', 'any'],
  policy_row: ['when', 'action'],
  script_types: ['onLoad', 'onChange', 'onSubmit'],
  ui_types: ['all', 'desktop', 'mobile'],
};

const YES_NO = 'yes or no; blank leaves it as it is (or the platform default).';

export const TABS: readonly Tab[] = [
  {
    name: 'item',
    purpose: 'The catalog item. One row; only the first row is read.',
    columns: [
      {
        header: 'name',
        field: 'item.name',
        help: 'Item name. Re-runs match the item by this name in the first catalog.',
        width: 30,
      },
      {
        header: 'catalogs',
        field: 'item.catalogs',
        help: 'Catalog titles, comma-separated (at least one).',
        width: 20,
      },
      {
        header: 'categories',
        field: 'item.categories',
        help: 'Category titles in those catalogs, comma-separated. The first is the main one.',
        width: 20,
      },
      {
        header: 'short_description',
        field: 'item.shortDescription',
        help: 'Short description.',
        width: 30,
      },
      {
        header: 'description',
        field: 'item.description',
        help: 'Description (HTML allowed).',
        width: 40,
      },
      {
        header: 'active',
        field: 'item.active',
        help: `${YES_NO} A new item is active unless this says no.`,
        list: 'yes_no',
      },
      {
        header: 'flow',
        field: 'item.flow',
        help: 'Fulfilment flow name (Flow Designer).',
        width: 20,
      },
      {
        header: 'available_for',
        field: 'item.availableFor',
        help: 'User criteria names, comma-separated.',
        width: 20,
      },
      {
        header: 'not_available_for',
        field: 'item.notAvailableFor',
        help: 'User criteria names, comma-separated.',
        width: 20,
      },
      {
        header: 'variable_sets',
        field: 'variableSets',
        help: 'Existing variable sets to attach, in order (internal names or titles), comma-separated.',
        width: 20,
      },
    ],
  },
  {
    name: 'sections',
    purpose: 'Form sections (containers). Variables join a section through their section column.',
    columns: [
      {
        header: 'name',
        field: 'sections[].name',
        help: 'Section name, lower case with _ (e.g. requester).',
        width: 18,
      },
      { header: 'title', field: 'sections[].title', help: 'Title shown on the form.', width: 24 },
      { header: 'show_title', field: 'sections[].showTitle', help: YES_NO, list: 'yes_no' },
      {
        header: 'layout',
        field: 'sections[].layout',
        help: 'Layout; blank = 1 Column Wide. Column 2 needs "2 Columns Wide, one side, then the other".',
        list: 'layouts',
        width: 40,
      },
    ],
  },
  {
    name: 'variables',
    purpose: "The questions, one row each, in form order. A section's rows must be together.",
    columns: [
      {
        header: 'name',
        field: 'variables[].name',
        help: 'Variable name, lower case with _ (e.g. phone_number). Re-runs match by it.',
        width: 18,
      },
      { header: 'question', field: 'variables[].question', help: 'Question text.', width: 28 },
      {
        header: 'type',
        field: 'variables[].type',
        help: 'Variable type label (dropdown).',
        list: 'types',
        width: 22,
      },
      {
        header: 'section',
        field: 'variables[].section',
        help: 'Section name; blank = outside any section.',
        width: 14,
      },
      {
        header: 'column',
        field: 'variables[].column',
        help: '1 or 2 (2 only in a two-column section); blank = 1.',
        list: 'column',
      },
      { header: 'mandatory', field: 'variables[].mandatory', help: YES_NO, list: 'yes_no' },
      { header: 'read_only', field: 'variables[].readOnly', help: YES_NO, list: 'yes_no' },
      { header: 'active', field: 'variables[].active', help: YES_NO, list: 'yes_no' },
      {
        header: 'help_text',
        field: 'variables[].helpText',
        help: 'Help text under the question.',
        width: 24,
      },
      { header: 'tooltip', field: 'variables[].tooltip', help: 'Tooltip.', width: 18 },
      {
        header: 'example_text',
        field: 'variables[].exampleText',
        help: 'Example (placeholder) text.',
        width: 18,
      },
      {
        header: 'default_value',
        field: 'variables[].defaultValue',
        help: 'Default: a value, or a javascript: expression (stored, never run by switchboard).',
        width: 28,
      },
      {
        header: 'reference_table',
        field: 'variables[].reference.table',
        help: 'Reference and List Collector: the table, e.g. sys_user.',
        width: 16,
      },
      {
        header: 'qualifier',
        field: 'variables[].reference.qualifier',
        help: 'Simple qualifier: an encoded query on that table, e.g. active=true. Use at most one of the three qualifier columns.',
        width: 22,
      },
      {
        header: 'qualifier_script',
        field: 'variables[].reference.qualifierScript',
        help: 'Advanced qualifier starting with javascript:.',
        width: 28,
      },
      {
        header: 'dynamic_filter',
        field: 'variables[].reference.dynamicFilter',
        help: 'Dynamic filter option name.',
        width: 16,
      },
      {
        header: 'lookup_table',
        field: 'variables[].lookup.table',
        help: 'Lookup types: the table.',
        width: 16,
      },
      {
        header: 'lookup_value_field',
        field: 'variables[].lookup.valueField',
        help: 'Lookup types: the field stored as the value.',
        width: 16,
      },
      {
        header: 'lookup_label_fields',
        field: 'variables[].lookup.labelFields',
        help: 'Lookup types: fields shown, comma-separated.',
        width: 18,
      },
      {
        header: 'after',
        field: 'variables[].after',
        help: 'Adding to an existing form: place right after this variable or section.',
        width: 14,
      },
      {
        header: 'before',
        field: 'variables[].before',
        help: 'Adding to an existing form: place right before this variable or section.',
        width: 14,
      },
    ],
  },
  {
    name: 'choices',
    purpose: 'Choices for Select Box and Multiple Choice variables, in order.',
    columns: [
      {
        header: 'variable',
        field: 'variables[].choices (by name)',
        help: 'The variable name.',
        width: 18,
      },
      { header: 'label', field: 'choices[].label', help: 'Text the user sees.', width: 20 },
      {
        header: 'value',
        field: 'choices[].value',
        help: 'Stored value; blank = the label.',
        width: 16,
      },
      {
        header: 'order',
        field: 'choices[].order',
        help: 'Order number; blank = after the others.',
      },
      { header: 'price', field: 'choices[].price', help: 'Price added when chosen.' },
    ],
  },
  {
    name: 'ui_policies',
    purpose: `UI policies. Each policy takes several rows with the same policy name: "when" rows are the conditions, "action" rows say what happens. switchboard can't create a UI policy or a new action (the platform won't link them through its API): create them in the UI from these rows; afterwards builds keep them matched and can change the conditions and the yes/no columns.`,
    columns: [
      {
        header: 'policy',
        field: 'uiPolicies[].name',
        help: 'Policy name; rows with the same name form one policy.',
        width: 26,
      },
      {
        header: 'row',
        field: '(when → when[], action → actions[])',
        help: 'when (a condition) or action.',
        list: 'policy_row',
      },
      {
        header: 'variable',
        field: 'when[].variable / actions[].variable',
        help: 'The variable (an action can also name a section).',
        width: 18,
      },
      {
        header: 'operator',
        field: 'when[].operator',
        help: 'when rows: the comparison.',
        list: 'operators',
      },
      {
        header: 'value',
        field: 'when[].value',
        help: 'when rows: the value (IN: comma-separated; none for ISEMPTY, ISNOTEMPTY).',
        width: 16,
      },
      {
        header: 'visible',
        field: 'actions[].visible',
        help: 'action rows: yes or no; blank = leave alone.',
        list: 'yes_no',
      },
      {
        header: 'mandatory',
        field: 'actions[].mandatory',
        help: 'action rows: yes or no; blank = leave alone.',
        list: 'yes_no',
      },
      {
        header: 'read_only',
        field: 'actions[].readOnly',
        help: 'action rows: yes or no; blank = leave alone.',
        list: 'yes_no',
      },
      {
        header: 'match',
        field: 'uiPolicies[].match',
        help: 'First row of the policy: all (AND, default) or any (OR).',
        list: 'match',
      },
      {
        header: 'on_load',
        field: 'uiPolicies[].onLoad',
        help: 'First row of the policy: also run when the form loads (default yes).',
        list: 'yes_no',
      },
      {
        header: 'reverse_if_false',
        field: 'uiPolicies[].reverseIfFalse',
        help: 'First row of the policy: undo when the condition is false (default yes).',
        list: 'yes_no',
      },
    ],
  },
  {
    name: 'client_scripts',
    purpose:
      "Catalog client scripts. onLoad and onSubmit scripts are built. An onChange script must be created in the UI (the platform won't store its variable through the API); afterwards builds can update its script.",
    columns: [
      {
        header: 'name',
        field: 'clientScripts[].name',
        help: 'Script name; re-runs match by it.',
        width: 26,
      },
      {
        header: 'type',
        field: 'clientScripts[].type',
        help: 'onLoad, onChange or onSubmit.',
        list: 'script_types',
      },
      {
        header: 'variable',
        field: 'clientScripts[].variable',
        help: 'onChange: the variable it watches.',
        width: 18,
      },
      {
        header: 'ui_type',
        field: 'clientScripts[].uiType',
        help: 'all (default for new scripts), desktop, or mobile (includes Service Portal).',
        list: 'ui_types',
      },
      {
        header: 'script',
        field: 'clientScripts[].script',
        help: 'The script (stored, never run by switchboard).',
        width: 60,
      },
    ],
  },
];

const ON_CHANGE = [
  'function onChange(control, oldValue, newValue, isLoading) {',
  "  if (isLoading || newValue === '') return;",
  "  g_form.hideFieldMsg('memory');",
  "  if (newValue === '32') g_form.showFieldMsg('memory', 'Needs your manager\\'s approval.', 'info');",
  '}',
].join('\n');

/** The filled-in example item. */
export const EXAMPLE: Sheets = {
  item: [
    {
      name: 'Laptop request (example)',
      catalogs: 'Service Catalog',
      categories: 'Hardware',
      short_description: 'Ask for a new laptop',
      description: '<p>Pick a model and memory. Developer laptops need a reason.</p>',
      active: 'no',
    },
  ],
  sections: [
    { name: 'requester', title: 'Who is it for', show_title: 'yes' },
    {
      name: 'device',
      title: 'Device',
      show_title: 'yes',
      layout: '2 Columns Wide, one side, then the other',
    },
  ],
  variables: [
    {
      name: 'requested_for',
      question: 'Requested for',
      type: 'Reference',
      section: 'requester',
      mandatory: 'yes',
      default_value: 'javascript:gs.getUserID()',
      reference_table: 'sys_user',
      qualifier: 'active=true',
    },
    {
      name: 'approver',
      question: 'Approving manager',
      type: 'Reference',
      section: 'requester',
      default_value: 'javascript:gs.getUser().getManagerID()',
      reference_table: 'sys_user',
      qualifier_script: "javascript:'active=true^sys_id!=' + gs.getUserID()",
    },
    {
      name: 'phone',
      question: 'Phone number',
      type: 'Single Line Text',
      section: 'requester',
      example_text: '+1 555 0100',
    },
    {
      name: 'laptop_model',
      question: 'Model',
      type: 'Select Box',
      section: 'device',
      column: '1',
      mandatory: 'yes',
    },
    { name: 'memory', question: 'Memory', type: 'Multiple Choice', section: 'device', column: '1' },
    {
      name: 'justification',
      question: 'Why do you need a developer laptop?',
      type: 'Multi Line Text',
      section: 'device',
      column: '1',
    },
    { name: 'needed_by', question: 'Needed by', type: 'Date', section: 'device', column: '2' },
    {
      name: 'also_notify',
      question: 'Also notify',
      type: 'List Collector',
      section: 'device',
      column: '2',
      reference_table: 'sys_user',
      qualifier: 'active=true',
    },
    {
      name: 'office',
      question: 'Delivery office',
      type: 'Lookup Select Box',
      lookup_table: 'cmn_location',
      lookup_value_field: 'name',
      lookup_label_fields: 'name,city',
    },
    {
      name: 'accept_terms',
      question: 'I will return my old laptop',
      type: 'CheckBox',
      help_text: 'IT collects it when the new one arrives.',
    },
  ],
  choices: [
    { variable: 'laptop_model', label: 'Standard', value: 'standard', order: '100' },
    {
      variable: 'laptop_model',
      label: 'Developer',
      value: 'developer',
      order: '200',
      price: '400',
    },
    {
      variable: 'laptop_model',
      label: 'Ultralight',
      value: 'ultralight',
      order: '300',
      price: '250',
    },
    { variable: 'memory', label: '16 GB', value: '16', order: '100' },
    { variable: 'memory', label: '32 GB', value: '32', order: '200', price: '150' },
  ],
  ui_policies: [
    {
      policy: 'Ask why for developer laptops',
      row: 'when',
      variable: 'laptop_model',
      operator: '=',
      value: 'developer',
      on_load: 'yes',
      reverse_if_false: 'yes',
    },
    {
      policy: 'Ask why for developer laptops',
      row: 'action',
      variable: 'justification',
      visible: 'yes',
      mandatory: 'yes',
    },
  ],
  client_scripts: [
    {
      name: 'Memory changed',
      type: 'onChange',
      variable: 'memory',
      ui_type: 'all',
      script: ON_CHANGE,
    },
  ],
};

// ---------------------------------------------------------------------------
// Sheet rows → definition (the mapping the README documents)

const cell = (r: Row, k: string): string | undefined => {
  const v = r[k]?.trim();
  return v === undefined || v === '' ? undefined : v;
};
const list = (r: Row, k: string): string[] | undefined =>
  cell(r, k)
    ?.split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
const yes = (r: Row, k: string): boolean | undefined => {
  const v = cell(r, k)?.toLowerCase();
  return v === undefined ? undefined : v === 'yes' || v === 'true';
};
const num = (r: Row, k: string): number | undefined => {
  const v = cell(r, k);
  return v === undefined ? undefined : Number(v);
};

function compact(o: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
}

/** Turns filled-in sheet rows into a `catalog_item_build` definition. */
export function rowsToDefinition(sheets: Sheets): Record<string, unknown> {
  const item = sheets.item[0] ?? {};
  const hasSections = sheets.sections.length > 0;
  const def: Record<string, unknown> = {
    item: compact({
      name: cell(item, 'name'),
      catalogs: list(item, 'catalogs'),
      categories: list(item, 'categories'),
      shortDescription: cell(item, 'short_description'),
      description: cell(item, 'description'),
      active: yes(item, 'active'),
      flow: cell(item, 'flow'),
      availableFor: list(item, 'available_for'),
      notAvailableFor: list(item, 'not_available_for'),
    }),
  };
  const sets = list(item, 'variable_sets');
  if (sets !== undefined) def['variableSets'] = sets;
  if (hasSections) {
    def['sections'] = sheets.sections.map((r) =>
      compact({
        name: cell(r, 'name'),
        title: cell(r, 'title'),
        showTitle: yes(r, 'show_title'),
        layout: cell(r, 'layout'),
      }),
    );
  }
  def['variables'] = sheets.variables.map((r) => {
    const name = cell(r, 'name');
    const choices = sheets.choices
      .filter((c) => cell(c, 'variable') === name)
      .map((c) =>
        compact({
          label: cell(c, 'label'),
          value: cell(c, 'value'),
          order: num(c, 'order'),
          price: num(c, 'price'),
        }),
      );
    const table = cell(r, 'reference_table');
    const lookupTable = cell(r, 'lookup_table');
    const section = cell(r, 'section');
    return compact({
      name,
      question: cell(r, 'question'),
      type: cell(r, 'type'),
      section: section ?? (hasSections ? null : undefined),
      column: num(r, 'column'),
      after: cell(r, 'after'),
      before: cell(r, 'before'),
      mandatory: yes(r, 'mandatory'),
      readOnly: yes(r, 'read_only'),
      active: yes(r, 'active'),
      helpText: cell(r, 'help_text'),
      tooltip: cell(r, 'tooltip'),
      exampleText: cell(r, 'example_text'),
      defaultValue: cell(r, 'default_value'),
      choices: choices.length === 0 ? undefined : choices,
      reference:
        table === undefined
          ? undefined
          : compact({
              table,
              qualifier: cell(r, 'qualifier'),
              qualifierScript: cell(r, 'qualifier_script'),
              dynamicFilter: cell(r, 'dynamic_filter'),
            }),
      lookup:
        lookupTable === undefined
          ? undefined
          : compact({
              table: lookupTable,
              valueField: cell(r, 'lookup_value_field'),
              labelFields: list(r, 'lookup_label_fields'),
            }),
    });
  });
  const policies = new Map<string, { first: Row; when: Row[]; actions: Row[] }>();
  for (const r of sheets.ui_policies) {
    const name = cell(r, 'policy');
    if (name === undefined) continue;
    const p = policies.get(name) ?? { first: r, when: [], actions: [] };
    if (cell(r, 'row') === 'action') p.actions.push(r);
    else p.when.push(r);
    policies.set(name, p);
  }
  if (policies.size > 0) {
    def['uiPolicies'] = [...policies].map(([name, p]) =>
      compact({
        name,
        match: cell(p.first, 'match'),
        onLoad: yes(p.first, 'on_load'),
        reverseIfFalse: yes(p.first, 'reverse_if_false'),
        when: p.when.map((r) =>
          compact({
            variable: cell(r, 'variable'),
            operator: cell(r, 'operator'),
            value: cell(r, 'value'),
          }),
        ),
        actions: p.actions.map((r) =>
          compact({
            variable: cell(r, 'variable'),
            visible: yes(r, 'visible'),
            mandatory: yes(r, 'mandatory'),
            readOnly: yes(r, 'read_only'),
          }),
        ),
      }),
    );
  }
  if (sheets.client_scripts.length > 0) {
    def['clientScripts'] = sheets.client_scripts.map((r) =>
      compact({
        name: cell(r, 'name'),
        type: cell(r, 'type'),
        variable: cell(r, 'variable'),
        uiType: cell(r, 'ui_type'),
        script: r['script'],
      }),
    );
  }
  return def;
}

// ---------------------------------------------------------------------------
// Writers

/** RFC 4180 CSV: quoted where needed, CRLF line ends. */
export function toCsv(tab: Tab, rows: readonly Row[]): string {
  const esc = (v: string): string => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
  const lines = [tab.columns.map((c) => c.header).join(',')];
  for (const r of rows) lines.push(tab.columns.map((c) => esc(r[c.header] ?? '')).join(','));
  return `${lines.join('\r\n')}\r\n`;
}

export function readme(): string {
  const out: string[] = [];
  out.push(
    '# Catalog item spreadsheet template',
    '',
    '<!-- Generated by `npm run docs:catalog-template` from scripts/catalog-template.ts. Edit that file, not this one. -->',
    '',
    'A sheet for designing a whole catalog item: the item, its sections, its questions, choices, UI policies and client scripts. Fill it in, then hand it to your assistant, which turns it into a `catalog_item_build` definition.',
    '',
    '- `catalog-template.xlsx`: the workbook, with dropdowns and a filled-in example (*Laptop request (example)*).',
    "- `item.csv`, `sections.csv`, `variables.csv`, `choices.csv`, `ui_policies.csv`, `client_scripts.csv`: the same tabs as CSV, for tools that can't read `.xlsx`.",
    '',
    '## For the assistant',
    '',
    '1. Read every tab. Map each column to the definition field in the tables below. A blank cell means "not given": leave the field out.',
    '2. **Always run `catalog_item_build` with `dryRun: true` first** and show the plan (what is created, updated, unchanged, unmanaged or removed, and the target update set). Fix any `problems` with the user.',
    '3. Build only after the user agrees with the plan. Never add `removeUnlisted` or `remove` unless the user asks for records to be deleted.',
    '4. **UI policies and onChange client scripts** can\'t be created through the API: the dry run reports each new one as a problem ("Create it in the UI"). Build without them, then tell the user to create them in the UI from the `ui_policies` and `client_scripts` rows. Once they exist, later builds with them listed match them, and can change conditions, the visible / mandatory / read-only columns and script bodies.',
    '5. Afterwards, `catalog_item_export` returns the item in the same shape, to compare with the sheet.',
    '',
    'Conventions:',
    '',
    '- Row order is form order (variables) and choice order (choices, unless `order` is given).',
    '- yes / no columns become `true` / `false`. Comma-separated cells become lists.',
    '- In `variables`, a blank `section` means outside any section when the sheet has sections.',
    "- Type labels are the instance's own (the dropdown lists the PDI's). Another instance may use different labels; the dry run lists the valid ones for any it doesn't know.",
    '- `javascript:` is allowed only in `default_value` and `qualifier_script`. It is stored as written and never run by switchboard.',
    '- Adding one question to an existing item: a sheet with just that row and an `after` (or `before`) adds it and leaves the rest of the form alone.',
    '',
  );
  for (const tab of TABS) {
    out.push(
      `## Tab \`${tab.name}\``,
      '',
      tab.purpose,
      '',
      '| Column | Definition field | Notes |',
      '| --- | --- | --- |',
    );
    for (const c of tab.columns) {
      const listNote =
        c.list === undefined
          ? ''
          : ` Dropdown: ${c.list === 'types' ? 'variable types' : LISTS[c.list].map((v) => `\`${v}\``).join(', ')}.`;
      out.push(`| \`${c.header}\` | \`${c.field}\` | ${c.help.replace(/\|/g, '\\|')}${listNote} |`);
    }
    out.push('');
  }
  out.push(
    '## Variable types in the dropdown',
    '',
    TYPE_LABELS.map((t) => `\`${t}\``).join(', '),
    '',
    'Container Start, Container Split and Container End are not in the list: the `sections` tab makes them.',
    '',
  );
  return out.join('\n');
}

const DATA_ROWS = 300;

export async function writeWorkbook(path: string): Promise<void> {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  wb.creator = 'switchboard';
  const fixed = new Date('2026-01-01T00:00:00Z');
  wb.created = fixed;
  wb.modified = fixed;

  // Dropdown values live on a hidden "lists" tab, added after the six tabs.
  const listNames = Object.keys(LISTS) as ListName[];
  const ranges = new Map<ListName, string>(
    listNames.map((name, i) => {
      const letter = String.fromCharCode(65 + i);
      return [name, `lists!$${letter}$2:$${letter}$${LISTS[name].length + 1}`];
    }),
  );

  for (const tab of TABS) {
    const ws = wb.addWorksheet(tab.name, { views: [{ state: 'frozen', ySplit: 1 }] });
    ws.columns = tab.columns.map((c) => ({
      header: c.header,
      key: c.header,
      width: c.width ?? 12,
    }));
    const header = ws.getRow(1);
    header.font = { bold: true };
    tab.columns.forEach((c, i) => {
      header.getCell(i + 1).note = `${c.field}\n${c.help}`;
    });
    for (const r of EXAMPLE[tab.name])
      ws.addRow(Object.fromEntries(tab.columns.map((c) => [c.header, r[c.header] ?? ''])));
    tab.columns.forEach((c, i) => {
      if (c.list === undefined) return;
      const formula = ranges.get(c.list) as string;
      for (let row = 2; row <= DATA_ROWS; row++) {
        ws.getCell(row, i + 1).dataValidation = {
          type: 'list',
          allowBlank: true,
          formulae: [formula],
          showErrorMessage: true,
          // Type labels can differ on other instances: warn, don't block.
          errorStyle: c.list === 'types' ? 'warning' : 'stop',
          error:
            c.list === 'types'
              ? 'Not a PDI type label; the dry run will check it.'
              : 'Pick a value from the list.',
        };
      }
    });
    if (tab.name === 'client_scripts')
      ws.getColumn('script').alignment = { wrapText: true, vertical: 'top' };
  }
  const listSheet = wb.addWorksheet('lists', { state: 'hidden' });
  listNames.forEach((name, i) => {
    listSheet.getCell(1, i + 1).value = name;
    LISTS[name].forEach((v, j) => (listSheet.getCell(j + 2, i + 1).value = v));
  });
  await wb.xlsx.writeFile(path);
}

async function main(): Promise<void> {
  const dir = fileURLToPath(new URL('../../docs/catalog-template/', import.meta.url));
  mkdirSync(dir, { recursive: true });
  await writeWorkbook(`${dir}catalog-template.xlsx`);
  for (const tab of TABS) writeFileSync(`${dir}${tab.name}.csv`, toCsv(tab, EXAMPLE[tab.name]));
  // Formatted the way `npm run format` checks it.
  const { format } = await import('prettier');
  writeFileSync(`${dir}README.md`, await format(readme(), { parser: 'markdown' }));
  process.stderr.write(`catalog template written to ${dir}\n`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    process.stderr.write(`${String(err)}\n`);
    process.exitCode = 1;
  });
}
