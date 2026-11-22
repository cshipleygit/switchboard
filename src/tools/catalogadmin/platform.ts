/**
 * Catalog authoring tables and fields (SPEC §8.16), as confirmed on the PDI (read-only probe
 * `scripts/pdi-catalogadmin-probe.ts`, 2026-11-22; PLAN.md Platform facts).
 *
 * - Every table extends `sys_metadata`; `item_option_new` > `question` (most variable fields,
 *   and the `type`, `layout` and `use_reference_qualifier` choices, live on `question`).
 * - Variable types are resolved by **label** through `sys_choice` (SPEC §7.6); only the labels
 *   below are named in code, never the stored codes.
 * - Containers: a start (holds the section title in `question_text`, `display_title`, `layout`),
 *   an optional split (two columns, "one side, then the other" only) and an end.
 * - Reference qualifiers: `use_reference_qualifier` = simple (`reference_qual_condition`),
 *   dynamic (`dynamic_ref_qual` → `sys_filter_option_dynamic`) or advanced (`reference_qual`).
 * - A variable belongs to an item (`cat_item`) or a set (`variable_set`), never both.
 */
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { servicesFor } from '../../sn/services.js';

export const T = {
  item: 'sc_cat_item',
  itemCategory: 'sc_cat_item_category',
  availableFor: 'sc_cat_item_user_criteria_mtom',
  notAvailableFor: 'sc_cat_item_user_criteria_no_mtom',
  variable: 'item_option_new',
  choice: 'question_choice',
  set: 'item_option_new_set',
  setItem: 'io_set_item',
  catalog: 'sc_catalog',
  category: 'sc_category',
  userCriteria: 'user_criteria',
  flow: 'sys_hub_flow',
  dynamicFilter: 'sys_filter_option_dynamic',
  uiPolicy: 'catalog_ui_policy',
  uiPolicyAction: 'catalog_ui_policy_action',
  clientScript: 'catalog_script_client',
} as const;

/*
 * UI policies and client scripts (M29 probe `--policies`, 2026-11-22; PLAN.md Platform facts):
 * - `catalog_ui_policy` (> `sys_ui_policy`): `short_description` (the name), `catalog_conditions`
 *   (`IO:<variable sys_id><operator><value>` joined by `^` or `^OR`, ending `^EQ`), `on_load`,
 *   `reverse_if_false`, `applies_to` (`item` | `set`), `catalog_item` or `variable_set`.
 * - `catalog_ui_policy_action` (> `sys_ui_policy_action`): `ui_policy`, `catalog_variable`
 *   (`IO:<sys_id>`), `variable` (the name), `visible` / `mandatory` / `disabled` = `true` |
 *   `false` | `ignore` ("Leave alone"), `catalog_item` or `variable_set`.
 * - `catalog_script_client` (> `sys_script_client`): `name`, `type`, `cat_variable`
 *   (`IO:<sys_id>`, onChange), `script`, `ui_type` (0 Desktop, 1 Mobile / Service Portal,
 *   10 All), `applies_to`, `cat_item` or `variable_set`.
 */
export const variableRef = (sysId: string): string => `IO:${sysId}`;
export const POLICY_CONDITION_END = '^EQ';
export const ACTION_LEAVE_ALONE = 'ignore';
export const UI_TYPE_VALUE = { desktop: '0', mobile: '1', all: '10' } as const;

/** The type labels the tools need to recognise (SPEC §8.16: codes are never hard-coded). */
export const TYPE_LABEL = {
  containerStart: 'Container Start',
  containerSplit: 'Container Split',
  containerEnd: 'Container End',
  reference: 'Reference',
  listCollector: 'List Collector',
  lookupSelect: 'Lookup Select Box',
  lookupMultiple: 'Lookup Multiple Choice',
  selectBox: 'Select Box',
  multipleChoice: 'Multiple Choice',
  masked: 'Masked',
} as const;
type TypeKey = keyof typeof TYPE_LABEL;

/** Container layout values (confirmed `question.layout` choices; `normal` is the default). */
export const LAYOUT_ONE_COLUMN = 'normal';
/** "2 Columns Wide, one side, then the other": the only layout that uses a split. */
export const LAYOUT_SPLIT = '2down';

/** Variable-set kinds → `item_option_new_set.type` (confirmed choices). */
export const SET_KIND = { single_row: 'one_to_one', multi_row: 'one_to_many' } as const;
export type SetKind = keyof typeof SET_KIND;

export interface VariableTypes {
  /** Label → value, for every type the instance offers. */
  readonly byLabel: ReadonlyMap<string, string>;
  /** Value → label. */
  readonly labelOf: ReadonlyMap<string, string>;
  readonly code: Readonly<Record<TypeKey, string>>;
  /** All labels, for error messages. */
  readonly labels: readonly string[];
}

/** The instance's variable types (from `question.type` choices, cached per instance). */
export async function variableTypes(ctx: ToolContext): Promise<VariableTypes> {
  const client = await ctx.instance.client();
  const list = await servicesFor(client).choices.choices(T.variable, 'type');
  const byLabel = new Map(list.map((c) => [c.label.toLowerCase(), c.value]));
  const labelOf = new Map(list.map((c) => [c.value, c.label]));
  const code = {} as Record<TypeKey, string>;
  for (const [key, label] of Object.entries(TYPE_LABEL) as Array<[TypeKey, string]>) {
    const value = byLabel.get(label.toLowerCase());
    if (value === undefined) {
      throw new SnError(
        'CHOICE_UNKNOWN',
        `The instance has no "${label}" variable type (item_option_new.type choices)`,
        { hint: 'switchboard recognises variable types by their standard labels.' },
      );
    }
    code[key] = value;
  }
  return { byLabel, labelOf, code, labels: list.map((c) => c.label) };
}

export function isContainer(types: VariableTypes, value: string): boolean {
  const c = types.code;
  return value === c.containerStart || value === c.containerSplit || value === c.containerEnd;
}

/** Types whose question takes choices. */
export function takesChoices(types: VariableTypes, value: string): boolean {
  return value === types.code.selectBox || value === types.code.multipleChoice;
}

/** Types that take `reference` (the table is `reference` or, for list collectors, `list_table`). */
export function takesReference(types: VariableTypes, value: string): boolean {
  return value === types.code.reference || value === types.code.listCollector;
}

export function takesLookup(types: VariableTypes, value: string): boolean {
  return value === types.code.lookupSelect || value === types.code.lookupMultiple;
}

/** Container record names for a section (SPEC §8.16 Matching). */
export const splitName = (section: string): string => `${section}_split`;
export const endName = (section: string): string => `${section}_end`;

/** Variable fields the build owns through its own inputs. */
export const VARIABLE_OWNED_FIELDS: ReadonlySet<string> = new Set([
  'cat_item',
  'variable_set',
  'type',
  'order',
  'name',
  'question_text',
  'mandatory',
  'read_only',
  'active',
  'help_text',
  'tooltip',
  'example_text',
  'default_value',
  'reference',
  'list_table',
  'use_reference_qualifier',
  'reference_qual',
  'reference_qual_condition',
  'dynamic_ref_qual',
  'lookup_table',
  'lookup_value',
  'lookup_label',
  'layout',
  'display_title',
]);

/** Item fields the build owns through its own inputs. */
export const ITEM_OWNED_FIELDS: ReadonlySet<string> = new Set([
  'name',
  'sc_catalogs',
  'category',
  'short_description',
  'description',
  'active',
  'flow_designer_flow',
]);

/** Variable-set fields the build owns. */
export const SET_OWNED_FIELDS: ReadonlySet<string> = new Set([
  'internal_name',
  'title',
  'type',
  'description',
]);

/** Fields read for every existing variable. */
export const VARIABLE_READ_FIELDS = [
  'sys_id',
  'name',
  'type',
  'order',
  'question_text',
  'mandatory',
  'read_only',
  'active',
  'help_text',
  'tooltip',
  'example_text',
  'default_value',
  'reference',
  'list_table',
  'use_reference_qualifier',
  'reference_qual',
  'reference_qual_condition',
  'dynamic_ref_qual',
  'lookup_table',
  'lookup_value',
  'lookup_label',
  'layout',
  'display_title',
] as const;
