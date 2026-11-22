/**
 * The shared definition shape of the catalog authoring tools (SPEC §8.16). The build tools take
 * it, `catalog_item_export` returns it. Shapes only: everything that needs the instance (names,
 * tables, choices, anchors) is checked by the resolve pass, which collects every problem.
 */
import * as z from 'zod/v4';
import { MAX_SCRIPT_VALUE_CHARS, MAX_TEXT_VALUE_CHARS } from '../../validation/fields.js';
import { FIELD_NAME, SYS_ID, TABLE_NAME } from '../../validation/identifiers.js';
import { fieldMapInput } from '../generic/write-common.js';

const name = z
  .string()
  .regex(FIELD_NAME, 'must be a name such as phone_number (lower case, digits, _)')
  .max(80);
const label = (max = 200) => z.string().min(1).max(max);
const text = z.string().max(MAX_TEXT_VALUE_CHARS);
const ref = z.string().min(1).max(200);

export const sectionShape = z.object({
  name: name.describe('Section name, the container record name (e.g. contact_details).'),
  title: label(400).optional().describe('Section title shown on the form.'),
  showTitle: z.boolean().optional().describe('Show the title on the form.'),
  layout: label()
    .optional()
    .describe(
      'Container layout label, e.g. "1 Column Wide" (default) or "2 Columns Wide, one side, then the other".',
    ),
});
export type SectionDef = z.output<typeof sectionShape>;

export const choiceShape = z.object({
  label: label(400).describe('Choice text.'),
  value: z.string().min(1).max(200).optional().describe('Stored value. Default: the label.'),
  order: z.number().int().optional().describe('Choice order.'),
  price: z.number().optional().describe('Price added when chosen.'),
});
export type ChoiceDef = z.output<typeof choiceShape>;

export const referenceShape = z.object({
  table: z.string().regex(TABLE_NAME).describe('Referenced table, e.g. sys_user.'),
  qualifier: z
    .string()
    .max(4000)
    .optional()
    .describe('Simple qualifier: an encoded query on the table, e.g. active=true.'),
  qualifierScript: z
    .string()
    .max(MAX_SCRIPT_VALUE_CHARS)
    .optional()
    .describe('Advanced qualifier starting with javascript:. Stored, never run by switchboard.'),
  dynamicFilter: ref.optional().describe('Dynamic filter option label or sys_id.'),
});
export type ReferenceDef = z.output<typeof referenceShape>;

export const lookupShape = z.object({
  table: z.string().regex(TABLE_NAME).describe('Lookup table.'),
  valueField: name.describe('Field stored as the value.'),
  labelFields: z.array(name).min(1).max(5).describe('Fields shown as the label.'),
});

export const variableShape = z.object({
  name: name.describe('Variable name; the match key.'),
  question: label(MAX_TEXT_VALUE_CHARS).optional().describe('Question text (needed to create).'),
  type: label()
    .optional()
    .describe('Variable type label, e.g. "Single Line Text", "Select Box" (needed to create).'),
  section: name
    .nullable()
    .optional()
    .describe('Section name; null = outside any section. Omitted: keep or join the neighbour.'),
  column: z
    .union([z.literal(1), z.literal(2)])
    .optional()
    .describe('Column 1 or 2.'),
  after: name.optional().describe('Place right after this variable, or after this section.'),
  before: name.optional().describe('Place right before this variable, or before this section.'),
  mandatory: z.boolean().optional().describe('Mandatory.'),
  readOnly: z.boolean().optional().describe('Read only.'),
  active: z.boolean().optional().describe('Active.'),
  helpText: text.optional().describe('Help text.'),
  tooltip: z.string().max(1000).optional().describe('Tooltip.'),
  exampleText: z.string().max(1000).optional().describe('Example (placeholder) text.'),
  defaultValue: z
    .string()
    .max(MAX_SCRIPT_VALUE_CHARS)
    .optional()
    .describe('Default: a literal or a javascript: expression (stored, never run here).'),
  choices: z.array(choiceShape).max(100).optional().describe('Choices, for choice types.'),
  reference: referenceShape
    .optional()
    .describe('Reference or list collector table and at most one qualifier.'),
  lookup: lookupShape.optional().describe('Lookup table and fields, for lookup types.'),
  fields: fieldMapInput
    .optional()
    .describe('Other item_option_new fields (field → value). Structural keys are refused.'),
});
export type VariableDef = z.output<typeof variableShape>;

/** UI policy condition operators (SPEC §8.16). */
export const POLICY_OPERATORS = [
  '=',
  '!=',
  'ISEMPTY',
  'ISNOTEMPTY',
  'LIKE',
  'NOT LIKE',
  'IN',
] as const;
export type PolicyOperator = (typeof POLICY_OPERATORS)[number];

export const policyConditionShape = z.object({
  variable: name.describe('Variable name.'),
  operator: z.enum(POLICY_OPERATORS).describe('=, !=, ISEMPTY, ISNOTEMPTY, LIKE, NOT LIKE or IN.'),
  value: z
    .string()
    .max(1000)
    .optional()
    .describe('Value to compare (IN: comma-separated). Not used by ISEMPTY/ISNOTEMPTY.'),
});
export type PolicyConditionDef = z.output<typeof policyConditionShape>;

export const policyActionShape = z.object({
  variable: name.describe('Variable the action changes.'),
  visible: z.boolean().optional().describe('Show (true) or hide (false). Omitted: leave alone.'),
  mandatory: z.boolean().optional().describe('Make mandatory or optional. Omitted: leave alone.'),
  readOnly: z.boolean().optional().describe('Make read only or editable. Omitted: leave alone.'),
});
export type PolicyActionDef = z.output<typeof policyActionShape>;

export const uiPolicyShape = z.object({
  name: label(160).describe('UI policy name (short description); the match key.'),
  when: z
    .array(policyConditionShape)
    .min(1)
    .max(20)
    .describe('Conditions on variables of this form.'),
  match: z.enum(['all', 'any']).optional().describe('all (default): AND; any: OR.'),
  onLoad: z
    .boolean()
    .optional()
    .describe('Also apply when the form loads (platform default true).'),
  reverseIfFalse: z
    .boolean()
    .optional()
    .describe('Undo the actions when the condition is false (platform default true).'),
  actions: z.array(policyActionShape).min(1).max(50).describe('What to do with which variables.'),
});
export type UiPolicyDef = z.output<typeof uiPolicyShape>;

export const CLIENT_SCRIPT_TYPES = ['onLoad', 'onChange', 'onSubmit'] as const;
export const UI_TYPES = ['desktop', 'mobile', 'all'] as const;
export type UiType = (typeof UI_TYPES)[number];

export const clientScriptShape = z.object({
  name: label(100).describe('Client script name; the match key.'),
  type: z.enum(CLIENT_SCRIPT_TYPES).describe('onLoad, onChange or onSubmit.'),
  variable: name.optional().describe('The variable an onChange script watches (onChange only).'),
  script: z
    .string()
    .min(1)
    .max(MAX_SCRIPT_VALUE_CHARS)
    .describe('The script (stored, never run here).'),
  uiType: z
    .enum(UI_TYPES)
    .optional()
    .describe('desktop, mobile (incl. Service Portal) or all. Default on create: all.'),
});
export type ClientScriptDef = z.output<typeof clientScriptShape>;

export const removeShape = z.object({
  variables: z.array(name).max(200).optional().describe('Variables to delete.'),
  sections: z
    .array(name)
    .max(50)
    .optional()
    .describe('Sections whose containers to delete (their variables stay).'),
  choices: z
    .array(z.object({ variable: name, values: z.array(z.string().min(1).max(200)).max(100) }))
    .max(200)
    .optional()
    .describe('Choices to delete, by variable and value.'),
  variableSets: z.array(ref).max(20).optional().describe('Variable sets to detach (items only).'),
  uiPolicies: z.array(label(160)).max(50).optional().describe('UI policies to delete, by name.'),
  clientScripts: z
    .array(label(100))
    .max(20)
    .optional()
    .describe('Client scripts to delete, by name.'),
});
export type RemoveDef = z.output<typeof removeShape>;

const sysIdShape = z.string().regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)');

export const itemShape = z.object({
  id: sysIdShape.optional().describe('sys_id of an existing item (pins the match).'),
  name: label(200).describe('Item name.'),
  catalogs: z.array(ref).min(1).max(10).describe('Catalog titles or sys_ids.'),
  categories: z
    .array(ref)
    .max(10)
    .optional()
    .describe('Category titles or sys_ids, within the catalogs.'),
  shortDescription: z.string().max(1000).optional().describe('Short description.'),
  description: text.optional().describe('Description (HTML).'),
  active: z.boolean().optional().describe('Active. Default true on create.'),
  flow: ref.optional().describe('Fulfillment flow name or sys_id.'),
  availableFor: z.array(ref).max(20).optional().describe('User criteria names or sys_ids.'),
  notAvailableFor: z.array(ref).max(20).optional().describe('User criteria names or sys_ids.'),
  fields: fieldMapInput.optional().describe('Other sc_cat_item fields, e.g. {"price": "10"}.'),
});
export type ItemDef = z.output<typeof itemShape>;

export const setShape = z.object({
  id: sysIdShape.optional().describe('sys_id of an existing set (pins the match).'),
  internalName: name.describe('Internal name; the match key.'),
  title: label(400).describe('Title.'),
  kind: z.enum(['single_row', 'multi_row']).describe('single_row or multi_row.'),
  description: z.string().max(1000).optional().describe('Description.'),
  fields: fieldMapInput.optional().describe('Other item_option_new_set fields.'),
});
export type SetDef = z.output<typeof setShape>;

export const sectionsInput = z
  .array(sectionShape)
  .max(50)
  .optional()
  .describe('Form sections (containers). Not allowed on multi-row sets.');
export const variablesInput = z
  .array(variableShape)
  .max(200)
  .optional()
  .describe('Variables in form order (see after/before for adding one).');
export const uiPoliciesInput = z
  .array(uiPolicyShape)
  .max(50)
  .optional()
  .describe(
    'Catalog UI policies made in the UI: their conditions and show/mandatory/read-only actions are matched and updated. New policies or actions are refused (the platform drops their link).',
  );
export const clientScriptsInput = z
  .array(clientScriptShape)
  .max(20)
  .optional()
  .describe(
    'Catalog client scripts. onLoad/onSubmit are created and updated; an onChange script must be made in the UI first (the platform drops its variable), then its script can be updated.',
  );
export const removeInput = removeShape
  .optional()
  .describe('Records to delete or detach (needs confirmation).');
export const removeUnlistedInput = z
  .boolean()
  .optional()
  .describe('Delete everything not listed (the definition becomes the source of truth).');
export const dryRunInput = z
  .boolean()
  .optional()
  .describe('Check and return the plan without writing.');
