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
