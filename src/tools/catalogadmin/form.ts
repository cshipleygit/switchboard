/**
 * The form part of both build tools (SPEC §8.16): resolve sections and variables against the
 * instance (collecting problems), place them (`placement.ts`), and turn the result into the
 * ordered record operations. Shared by `catalog_item_build` and `catalog_variable_set_build`.
 */
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import type { SnRecord } from '../../sn/shape.js';
import { validateEncodedQuery } from '../../validation/encoded-query.js';
import type { FieldMap, FieldValue } from '../../validation/fields.js';
import { storedDefaultValue, storedQualifierScript } from '../../validation/stored-values.js';
import { assertNoPasswordFields, writableFieldMap } from '../generic/write-common.js';
import type { ToolContext } from '../../server/define-tool.js';
import { existingFields, findOne, tableExists, text, type Problems } from './lookups.js';
import {
  FormTree,
  assignOrders,
  flatten,
  parseForm,
  placeVariables,
  type FormEntry,
  type ParsedForm,
  type PlaceRequest,
} from './placement.js';
import {
  LAYOUT_ONE_COLUMN,
  LAYOUT_SPLIT,
  T,
  VARIABLE_OWNED_FIELDS,
  VARIABLE_READ_FIELDS as VARIABLE_READ,
  endName,
  isContainer,
  splitName,
  takesChoices,
  takesLookup,
  takesReference,
  type VariableTypes,
} from './platform.js';
import type { ChoiceDef, RemoveDef, SectionDef, VariableDef } from './schema.js';

// ---------------------------------------------------------------------------
// Plan types

export type RecordKind =
  | 'item'
  | 'set'
  | 'category'
  | 'availableFor'
  | 'notAvailableFor'
  | 'section'
  | 'variable'
  | 'choice'
  | 'variableSet'
  | 'uiPolicy'
  | 'uiPolicyAction'
  | 'clientScript';

export interface Op {
  readonly kind: RecordKind;
  readonly action: 'create' | 'update' | 'delete';
  readonly table: string;
  /** What the record is called in results, e.g. `phone_number` or `size=small`. */
  readonly name: string;
  readonly sysId?: string;
  readonly fields?: FieldMap;
  /** Fields set to a sys_id known only when the run gets there: field → id key. */
  readonly links?: Readonly<Record<string, string>>;
  /**
   * Fields built from text and sys_ids known only when the run gets there (a UI policy condition
   * naming a variable created earlier in the same run): field → parts, joined in order.
   */
  readonly compose?: Readonly<Record<string, readonly ComposePart[]>>;
  /** The id key under which a created record's sys_id is remembered. */
  readonly produces?: string;
  /** Only the order changes on a record the definition doesn't list. */
  readonly reorderOnly?: boolean;
  /**
   * A link row the platform may add on its own (setting `sc_cat_item.category` creates the
   * `sc_cat_item_category` row; a business rule then refuses a duplicate): just before the
   * create, look for a row with these fields' values and skip the create when one exists.
   */
  readonly unlessExists?: readonly string[];
}

/** Literal text, or the sys_id remembered under an id key (see `Op.produces`). */
export type ComposePart = string | { readonly id: string };

/** Joins compose parts; `undefined` when an id is not known (yet). */
export function composeValue(
  parts: readonly ComposePart[],
  ids: ReadonlyMap<string, string>,
): string | undefined {
  let out = '';
  for (const p of parts) {
    if (typeof p === 'string') out += p;
    else {
      const id = ids.get(p.id);
      if (id === undefined) return undefined;
      out += id;
    }
  }
  return out;
}

export interface KindPlan {
  readonly create: string[];
  readonly update: string[];
  readonly unchanged: string[];
  readonly unmanaged: string[];
  readonly remove: string[];
}

export const emptyKind = (): KindPlan => ({
  create: [],
  update: [],
  unchanged: [],
  unmanaged: [],
  remove: [],
});

export type PlanByKind = Partial<Record<RecordKind, KindPlan>>;

export function kindOf(plan: PlanByKind, kind: RecordKind): KindPlan {
  const hit = plan[kind];
  if (hit !== undefined) return hit;
  const made = emptyKind();
  plan[kind] = made;
  return made;
}

// ---------------------------------------------------------------------------
// Value comparison

export function toStored(v: FieldValue): string {
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}

const normaliseQuery = (v: string): string => v.trim().replace(/\^EQ$/, '');

function same(field: string, desired: FieldValue, existing: unknown): boolean {
  const want = toStored(desired);
  const have = text(existing);
  if (field === 'reference_qual_condition' || field === 'catalog_conditions') {
    return normaliseQuery(want) === normaliseQuery(have);
  }
  if (field === 'sc_catalogs') {
    const set = (s: string) => [...new Set(s.split(',').filter((x) => x !== ''))].sort().join(',');
    return set(want) === set(have);
  }
  return want === have;
}

/** The desired fields whose value differs from the record's. */
export function diffFields(desired: FieldMap, existing: SnRecord): FieldMap {
  const out: FieldMap = {};
  for (const [k, v] of Object.entries(desired)) {
    if (!same(k, v, existing[k])) out[k] = v;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Existing form

export interface ExistingForm {
  /** Every `item_option_new` of the item or set (containers included). */
  readonly records: readonly SnRecord[];
  /** `question_choice` rows of those variables. */
  readonly choices: readonly SnRecord[];
}

/** Reads the variables of an item or set, and their choices. */
export async function readForm(
  client: SnClient,
  parentField: 'cat_item' | 'variable_set',
  parentId: string,
  extraFields: readonly string[],
): Promise<ExistingForm> {
  const fields = [
    ...new Set(['sys_id', 'name', 'type', 'order', ...VARIABLE_READ, ...extraFields]),
  ];
  const res = await listRecords(client, T.variable, {
    query: `${parentField}=${parentId}^ORDERBYorder`,
    fields,
    limit: MAX_EXISTING,
  });
  if (res.nextOffset !== undefined) {
    throw new SnError('RESULT_TOO_LARGE', `More than ${MAX_EXISTING} variables on this form`);
  }
  const ids = res.records.map((r) => text(r['sys_id'])).filter((v) => v !== '');
  const choices: SnRecord[] = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const c = await listRecords(client, T.choice, {
      query: `questionIN${chunk.join(',')}^ORDERBYorder`,
      fields: ['sys_id', 'question', 'text', 'value', 'order', 'misc'],
      limit: 5000,
    });
    choices.push(...c.records);
  }
  return { records: res.records, choices };
}

const MAX_EXISTING = 1000;

export function formEntries(types: VariableTypes, records: readonly SnRecord[]): FormEntry[] {
  return records.map((r) => {
    const type = text(r['type']);
    const kind =
      type === types.code.containerStart
        ? 'start'
        : type === types.code.containerSplit
          ? 'split'
          : type === types.code.containerEnd
            ? 'end'
            : 'var';
    const order = Number(text(r['order']));
    return {
      sysId: text(r['sys_id']),
      name: text(r['name']),
      kind,
      order: Number.isFinite(order) ? order : 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Resolving sections and variables

export interface ResolvedSection {
  readonly def: SectionDef;
  readonly index: number;
  /** The layout value to write, when given. */
  readonly layout?: string;
}

export async function resolveSections(
  ctx: ToolContext,
  defs: readonly SectionDef[],
  problems: Problems,
): Promise<ResolvedSection[]> {
  const client = await ctx.instance.client();
  const choices = servicesFor(client).choices;
  const out: ResolvedSection[] = [];
  const seen = new Set<string>();
  for (const [index, def] of defs.entries()) {
    const path = `sections[${index}]`;
    if (seen.has(def.name)) problems.add(`${path}.name`, `section ${def.name} is listed twice`);
    seen.add(def.name);
    let layout: string | undefined;
    if (def.layout !== undefined) {
      layout = await problems.catch(`${path}.layout`, () =>
        choices.resolve(T.variable, 'layout', def.layout as string),
      );
    }
    out.push({ def, index, ...(layout === undefined ? {} : { layout }) });
  }
  return out;
}

export interface ResolvedChoice {
  readonly value: string;
  readonly fields: FieldMap;
  readonly orderGiven: boolean;
}

export interface ResolvedVariable {
  readonly def: VariableDef;
  readonly index: number;
  /** The existing record, when the variable exists. */
  readonly existing?: SnRecord;
  /** The type value after this run. */
  readonly type: string;
  /** Fields to write (without order and the parent link). */
  readonly desired: FieldMap;
  readonly choices?: readonly ResolvedChoice[];
}

/** Turns the definition's variables into desired field values, recording every problem. */
export async function resolveVariables(
  ctx: ToolContext,
  defs: readonly VariableDef[],
  existingByName: ReadonlyMap<string, SnRecord>,
  types: VariableTypes,
  problems: Problems,
): Promise<ResolvedVariable[]> {
  const client = await ctx.instance.client();
  const out: ResolvedVariable[] = [];
  const seen = new Set<string>();
  for (const [index, def] of defs.entries()) {
    const path = `variables[${index}]`;
    if (seen.has(def.name)) problems.add(`${path}.name`, `variable ${def.name} is listed twice`);
    seen.add(def.name);
    const existing = existingByName.get(def.name);
    if (existing !== undefined && isContainer(types, text(existing['type']))) {
      problems.add(`${path}.name`, `${def.name} is a section container; use sections`);
      continue;
    }
    const desired: FieldMap = {};

    // Type
    let type = existing === undefined ? '' : text(existing['type']);
    if (def.type !== undefined) {
      const value = types.byLabel.get(def.type.trim().toLowerCase());
      if (value === undefined) {
        problems.add(
          `${path}.type`,
          `unknown variable type "${def.type}". Valid: ${types.labels.join(', ')}`,
        );
      } else if (isContainer(types, value)) {
        problems.add(`${path}.type`, 'container types are written from sections');
      } else {
        type = value;
        desired['type'] = value;
      }
    }
    if (existing === undefined) {
      desired['name'] = def.name;
      if (def.type === undefined) problems.add(`${path}.type`, 'is needed to create a variable');
      if (def.question === undefined) {
        problems.add(`${path}.question`, 'is needed to create a variable');
      }
    }

    // Plain fields
    const plain: Array<[keyof VariableDef, string]> = [
      ['question', 'question_text'],
      ['mandatory', 'mandatory'],
      ['readOnly', 'read_only'],
      ['active', 'active'],
      ['helpText', 'help_text'],
      ['tooltip', 'tooltip'],
      ['exampleText', 'example_text'],
    ];
    for (const [key, field] of plain) {
      const v = def[key];
      if (v !== undefined) desired[field] = v as FieldValue;
    }
    if (def.defaultValue !== undefined) {
      const stored = await problems.catch(`${path}.defaultValue`, () =>
        storedDefaultValue(def.defaultValue, `${path}.defaultValue`),
      );
      if (stored !== undefined) desired['default_value'] = stored.value;
    }

    // Reference and qualifiers
    if (def.reference !== undefined) {
      await resolveReference(client, def, path, type, types, desired, problems);
    } else if (existing === undefined && type !== '' && takesReference(types, type)) {
      problems.add(`${path}.reference`, 'is needed to create a reference or list collector');
    }

    // Lookup
    if (def.lookup !== undefined) {
      if (type !== '' && !takesLookup(types, type)) {
        problems.add(`${path}.lookup`, 'only lookup types take lookup');
      } else {
        const chain = await tableExists(client, def.lookup.table, `${path}.lookup.table`, problems);
        if (chain !== undefined) {
          const wanted = [def.lookup.valueField, ...def.lookup.labelFields];
          const found = await existingFields(client, chain, wanted);
          for (const f of wanted) {
            if (!found.has(f))
              problems.add(`${path}.lookup`, `${def.lookup.table} has no field ${f}`);
          }
        }
        desired['lookup_table'] = def.lookup.table;
        desired['lookup_value'] = def.lookup.valueField;
        desired['lookup_label'] = def.lookup.labelFields.join(',');
      }
    } else if (existing === undefined && type !== '' && takesLookup(types, type)) {
      problems.add(`${path}.lookup`, 'is needed to create a lookup variable');
    }

    // Other fields
    if (def.fields !== undefined) {
      const fields = await problems.catch(`${path}.fields`, async () => {
        const f = writableFieldMap(def.fields as Record<string, unknown>);
        await assertNoPasswordFields(ctx, T.variable, f);
        return f;
      });
      if (fields !== undefined) {
        for (const [k, v] of Object.entries(fields)) {
          if (VARIABLE_OWNED_FIELDS.has(k)) {
            problems.add(`${path}.fields.${k}`, 'is set by its own input or by switchboard');
          } else desired[k] = v;
        }
      }
    }

    // Choices
    let choices: ResolvedChoice[] | undefined;
    if (def.choices !== undefined) {
      if (type !== '' && !takesChoices(types, type)) {
        problems.add(
          `${path}.choices`,
          'only choice types (Select Box, Multiple Choice) take choices',
        );
      }
      choices = resolveChoices(def.choices, `${path}.choices`, problems);
    } else if (
      existing === undefined &&
      type !== '' &&
      takesChoices(types, type) &&
      def.fields?.['choice_table'] === undefined
    ) {
      problems.add(`${path}.choices`, 'a new choice variable needs choices');
    }

    out.push({
      def,
      index,
      ...(existing === undefined ? {} : { existing }),
      type,
      desired,
      ...(choices === undefined ? {} : { choices }),
    });
  }
  return out;
}

async function resolveReference(
  client: SnClient,
  def: VariableDef,
  path: string,
  type: string,
  types: VariableTypes,
  desired: FieldMap,
  problems: Problems,
): Promise<void> {
  const ref = def.reference;
  if (ref === undefined) return;
  if (type !== '' && !takesReference(types, type)) {
    problems.add(`${path}.reference`, 'only Reference and List Collector variables take reference');
    return;
  }
  const modes = [ref.qualifier, ref.qualifierScript, ref.dynamicFilter].filter(
    (v) => v !== undefined,
  );
  if (modes.length > 1) {
    problems.add(
      `${path}.reference`,
      'give at most one of qualifier, qualifierScript, dynamicFilter',
    );
    return;
  }
  const chain = await tableExists(client, ref.table, `${path}.reference.table`, problems);
  desired[type === types.code.listCollector ? 'list_table' : 'reference'] = ref.table;

  if (ref.qualifier !== undefined) {
    const q = await problems.catch(`${path}.reference.qualifier`, () =>
      validateEncodedQuery(ref.qualifier, `${path}.reference.qualifier`),
    );
    if (q !== undefined && chain !== undefined) {
      const names = q.tokens.flatMap((t) =>
        t.kind === 'eq' ? [] : [t.field.split('.')[0] as string],
      );
      const found = await existingFields(client, chain, names);
      for (const n of new Set(names)) {
        if (!found.has(n))
          problems.add(`${path}.reference.qualifier`, `${ref.table} has no field ${n}`);
      }
    }
    desired['use_reference_qualifier'] = 'simple';
    desired['reference_qual_condition'] = ref.qualifier;
  } else if (ref.qualifierScript !== undefined) {
    // SPEC §10.2 item 6: stored as metadata, never placed in a query, never run.
    const s = await problems.catch(`${path}.reference.qualifierScript`, () =>
      storedQualifierScript(ref.qualifierScript, `${path}.reference.qualifierScript`),
    );
    if (s !== undefined) {
      desired['use_reference_qualifier'] = 'advanced';
      desired['reference_qual'] = s.value;
    }
  } else if (ref.dynamicFilter !== undefined) {
    const found = await findOne(
      client,
      {
        table: T.dynamicFilter,
        matchFields: ['label'],
        extra: 'available_for_ref_qual=true',
        what: 'dynamic filter option',
      },
      ref.dynamicFilter,
      `${path}.reference.dynamicFilter`,
      problems,
    );
    if (found !== undefined) {
      desired['use_reference_qualifier'] = 'dynamic';
      desired['dynamic_ref_qual'] = found.sysId;
    }
  }
}

function resolveChoices(
  defs: readonly ChoiceDef[],
  path: string,
  problems: Problems,
): ResolvedChoice[] {
  const seen = new Set<string>();
  return defs.map((c, i) => {
    const value = c.value ?? c.label;
    if (seen.has(value))
      problems.add(`${path}[${i}].value`, `choice value ${value} is listed twice`);
    seen.add(value);
    const fields: FieldMap = { text: c.label, value };
    if (c.order !== undefined) fields['order'] = c.order;
    if (c.price !== undefined) fields['misc'] = c.price;
    return { value, fields, orderGiven: c.order !== undefined };
  });
}

// ---------------------------------------------------------------------------
// Planning the form

export interface FormPlanInput {
  readonly types: VariableTypes;
  readonly parentField: 'cat_item' | 'variable_set';
  /** The id key of the item or set (see `Op.links`). */
  readonly parentKey: string;
  readonly existing: ExistingForm;
  readonly sections: readonly ResolvedSection[];
  readonly variables: readonly ResolvedVariable[];
  readonly remove: RemoveDef | undefined;
  readonly removeUnlisted: boolean;
  /** Multi-row sets take no sections. */
  readonly sectionsAllowed: boolean;
}

export interface FormPlan {
  /** Creates and updates in form order, then choices. */
  readonly writes: Op[];
  /** Deletes, run last. */
  readonly deletes: Op[];
  readonly byKind: PlanByKind;
  /** Unlisted records whose order number changes. */
  readonly reordered: string[];
  /** Containers the shape can't express (nested or unbalanced). */
  readonly opaque: readonly string[];
}

export const varKey = (name: string): string => `var:${name}`;

export function planForm(input: FormPlanInput, problems: Problems): FormPlan {
  const { types, existing } = input;
  const entries = formEntries(types, existing.records);
  const parsed: ParsedForm = parseForm(entries);
  const recordById = new Map(existing.records.map((r) => [text(r['sys_id']), r]));
  const varsByName = new Map<string, SnRecord[]>();
  for (const e of entries) {
    if (e.kind !== 'var') continue;
    const list = varsByName.get(e.name) ?? [];
    list.push(recordById.get(e.sysId) as SnRecord);
    varsByName.set(e.name, list);
  }
  const orderByKey = new Map<string, number>();
  const orderById = new Map<string, number>();
  for (const e of entries) {
    orderByKey.set(e.name, e.order);
    orderById.set(e.sysId, e.order);
  }

  const byKind: PlanByKind = {};
  const variablesPlan = kindOf(byKind, 'variable');
  const sectionsPlan = kindOf(byKind, 'section');
  const choicesPlan = kindOf(byKind, 'choice');
  const listedVars = new Set(input.variables.map((v) => v.def.name));
  const listedSections = new Set(input.sections.map((s) => s.def.name));
  const parsedSections = parsed.nodes.flatMap((n) => (n.kind === 'section' ? [n] : []));

  if (!input.sectionsAllowed && input.sections.length > 0) {
    problems.add('sections', 'multi-row variable sets have no sections');
  }
  if (parsed.opaque.length > 0 && (input.variables.length > 0 || input.sections.length > 0)) {
    problems.add(
      'variables',
      `the current form has nested or unbalanced containers (${parsed.opaque.join(', ')}), which v1 can't rearrange`,
    );
  }
  for (const [name, list] of varsByName) {
    if (list.length > 1 && listedVars.has(name)) {
      problems.add('variables', `the form has ${list.length} variables named ${name}`);
    }
  }
  for (const s of input.sections) {
    if (varsByName.has(s.def.name) || listedVars.has(s.def.name)) {
      problems.add(`sections[${s.index}].name`, `${s.def.name} is also a variable name`);
    }
    if (parsedSections.every((p) => p.name !== s.def.name)) {
      for (const n of [splitName(s.def.name), endName(s.def.name)]) {
        if (orderByKey.has(n) || listedVars.has(n)) {
          problems.add(`sections[${s.index}].name`, `the container name ${n} is already used`);
        }
      }
    }
  }

  // Removals
  const removeVars = new Set<string>();
  const removeSections = new Set<string>();
  (input.remove?.variables ?? []).forEach((name, i) => {
    if (!varsByName.has(name)) problems.add(`remove.variables[${i}]`, `no variable named ${name}`);
    else if (listedVars.has(name)) {
      problems.add(`remove.variables[${i}]`, `${name} is also listed in variables`);
    } else removeVars.add(name);
  });
  (input.remove?.sections ?? []).forEach((name, i) => {
    if (parsedSections.every((p) => p.name !== name)) {
      problems.add(`remove.sections[${i}]`, `no section named ${name}`);
    } else if (listedSections.has(name)) {
      problems.add(`remove.sections[${i}]`, `${name} is also listed in sections`);
    } else removeSections.add(name);
  });
  if (input.removeUnlisted) {
    for (const name of varsByName.keys()) if (!listedVars.has(name)) removeVars.add(name);
    for (const s of parsedSections) if (!listedSections.has(s.name)) removeSections.add(s.name);
  }

  // Placement
  const tree = new FormTree(parsed.nodes);
  for (const name of removeVars) tree.removeVariable(name);
  for (const name of removeSections) tree.dissolveSection(name);
  for (const s of input.sections) tree.addSection(s.def.name);

  const order: string[] = [];
  let last: string | undefined;
  for (const v of input.variables) {
    const s = v.def.section;
    if (s === undefined || s === null) continue;
    if (s !== last && order.includes(s)) {
      problems.add(
        `variables[${v.index}].section`,
        `the variables of section ${s} are not together in the list`,
      );
    }
    if (s !== last) order.push(s);
    last = s;
  }
  const requests: PlaceRequest[] = input.variables.map((v) => ({
    name: v.def.name,
    ...(v.def.section === undefined ? {} : { section: v.def.section }),
    ...(v.def.column === undefined ? {} : { column: (v.def.column - 1) as 0 | 1 }),
    ...(v.def.after === undefined ? {} : { after: v.def.after }),
    ...(v.def.before === undefined ? {} : { before: v.def.before }),
  }));
  for (const p of placeVariables(tree, requests)) {
    const v = input.variables[p.index] as ResolvedVariable;
    problems.add(`variables[${v.index}].${p.field}`, p.message);
  }

  // Layouts and columns
  const startRecord = (name: string): SnRecord | undefined => {
    const node = parsedSections.find((p) => p.name === name);
    return node?.startId === undefined ? undefined : recordById.get(node.startId);
  };
  const layoutOf = (name: string): string => {
    const listed = input.sections.find((s) => s.def.name === name);
    if (listed?.layout !== undefined) return listed.layout;
    const rec = startRecord(name);
    return rec === undefined ? LAYOUT_ONE_COLUMN : text(rec['layout']) || LAYOUT_ONE_COLUMN;
  };
  for (const node of tree.nodes) {
    if (node.kind !== 'section' || node.columns[1].length === 0) continue;
    if (layoutOf(node.name) === LAYOUT_SPLIT) continue;
    for (const name of node.columns[1]) {
      const v = input.variables.find((x) => x.def.name === name);
      problems.add(
        v === undefined ? 'sections' : `variables[${v.index}].column`,
        `column 2 needs the section layout "2 Columns Wide, one side, then the other" (section ${node.name})`,
      );
    }
  }

  // Orders and operations, in form order
  const flat = flatten(tree, { split: splitName, end: endName });
  const idOf = (e: (typeof flat)[number]): string | undefined =>
    e.kind === 'var' ? text(varsByName.get(e.key)?.[0]?.['sys_id']) || undefined : e.sysId;
  const orders = assignOrders(
    flat.map((e) => {
      const id = idOf(e);
      return id === undefined ? undefined : orderById.get(id);
    }),
  );
  const touchedSections = new Set<string>();
  const resolvedByName = new Map(input.variables.map((v) => [v.def.name, v]));
  const writes: Op[] = [];
  const reordered: string[] = [];
  const link = { [input.parentField]: input.parentKey };

  flat.forEach((e, i) => {
    const order = orders[i] as number;
    if (e.kind === 'var') {
      const r = resolvedByName.get(e.key);
      const rec = varsByName.get(e.key)?.[0];
      if (r === undefined) {
        variablesPlan.unmanaged.push(e.key);
        if (rec !== undefined && orderById.get(text(rec['sys_id'])) !== order) {
          reordered.push(e.key);
          writes.push(updateOp('variable', e.key, text(rec['sys_id']), { order }, true));
        }
        return;
      }
      if (rec === undefined) {
        variablesPlan.create.push(e.key);
        writes.push({
          kind: 'variable',
          action: 'create',
          table: T.variable,
          name: e.key,
          fields: { ...r.desired, order },
          links: link,
          produces: varKey(e.key),
        });
        return;
      }
      const changes = diffFields({ ...r.desired, order }, rec);
      if (Object.keys(changes).length === 0) variablesPlan.unchanged.push(e.key);
      else {
        variablesPlan.update.push(e.key);
        writes.push(updateOp('variable', e.key, text(rec['sys_id']), changes));
      }
      return;
    }
    // Containers
    const section = e.section as string;
    const listed = input.sections.find((s) => s.def.name === section);
    const desired: FieldMap = { order };
    if (e.kind === 'start' && listed !== undefined) {
      if (listed.def.title !== undefined) desired['question_text'] = listed.def.title;
      if (listed.def.showTitle !== undefined) desired['display_title'] = listed.def.showTitle;
      if (listed.layout !== undefined) desired['layout'] = listed.layout;
    }
    const label = e.kind === 'start' ? section : e.key;
    if (e.sysId === undefined) {
      const type =
        e.kind === 'start'
          ? types.code.containerStart
          : e.kind === 'split'
            ? types.code.containerSplit
            : types.code.containerEnd;
      const fields: FieldMap = { name: e.key, type, ...desired };
      if (e.kind === 'start') {
        fields['question_text'] = listed?.def.title ?? section;
        fields['layout'] = listed?.layout ?? LAYOUT_ONE_COLUMN;
      }
      if (e.kind === 'start') sectionsPlan.create.push(section);
      writes.push({
        kind: 'section',
        action: 'create',
        table: T.variable,
        name: label,
        fields,
        links: link,
        // A UI policy action can name the section (its container start).
        ...(e.kind === 'start' ? { produces: varKey(section) } : {}),
      });
      return;
    }
    const rec = recordById.get(e.sysId) as SnRecord;
    const changes = diffFields(desired, rec);
    if (e.kind === 'start' && listed === undefined) sectionsPlan.unmanaged.push(section);
    if (Object.keys(changes).length > 0) {
      if (listed === undefined) reordered.push(label);
      else touchedSections.add(section);
      writes.push(updateOp('section', label, e.sysId, changes, listed === undefined));
    }
  });
  for (const s of input.sections) {
    if (sectionsPlan.create.includes(s.def.name)) continue;
    if (touchedSections.has(s.def.name)) sectionsPlan.update.push(s.def.name);
    else sectionsPlan.unchanged.push(s.def.name);
  }

  // Choices
  const deletes: Op[] = [];
  const choicesByVar = new Map<string, SnRecord[]>();
  for (const c of existing.choices) {
    const list = choicesByVar.get(text(c['question'])) ?? [];
    list.push(c);
    choicesByVar.set(text(c['question']), list);
  }
  for (const v of input.variables) {
    const rec = varsByName.get(v.def.name)?.[0];
    const current = rec === undefined ? [] : (choicesByVar.get(text(rec['sys_id'])) ?? []);
    if (v.choices === undefined) continue;
    let max = Math.max(0, ...current.map((c) => Number(text(c['order'])) || 0));
    for (const c of v.choices) {
      const label = `${v.def.name}=${c.value}`;
      const have = current.find((x) => text(x['value']) === c.value);
      if (have === undefined) {
        const fields = { ...c.fields };
        if (!c.orderGiven) {
          max += 100;
          fields['order'] = max;
        }
        choicesPlan.create.push(label);
        writes.push({
          kind: 'choice',
          action: 'create',
          table: T.choice,
          name: label,
          fields,
          links: { question: varKey(v.def.name) },
        });
        continue;
      }
      const desired = { ...c.fields };
      const changes = diffFields(desired, have);
      if (Object.keys(changes).length === 0) choicesPlan.unchanged.push(label);
      else {
        choicesPlan.update.push(label);
        writes.push(updateOp('choice', label, text(have['sys_id']), changes));
      }
    }
    const listedValues = new Set(v.choices.map((c) => c.value));
    for (const c of current) {
      if (listedValues.has(text(c['value']))) continue;
      const label = `${v.def.name}=${text(c['value'])}`;
      if (input.removeUnlisted) {
        choicesPlan.remove.push(label);
        deletes.push(deleteOp('choice', T.choice, label, text(c['sys_id'])));
      } else choicesPlan.unmanaged.push(label);
    }
  }
  (input.remove?.choices ?? []).forEach((spec, i) => {
    const rec = varsByName.get(spec.variable)?.[0];
    if (rec === undefined) {
      problems.add(`remove.choices[${i}].variable`, `no variable named ${spec.variable}`);
      return;
    }
    const current = choicesByVar.get(text(rec['sys_id'])) ?? [];
    for (const value of spec.values) {
      const label = `${spec.variable}=${value}`;
      const have = current.find((c) => text(c['value']) === value);
      if (have === undefined) {
        problems.add(`remove.choices[${i}].values`, `${spec.variable} has no choice ${value}`);
      } else if (!choicesPlan.remove.includes(label)) {
        if (resolvedByName.get(spec.variable)?.choices?.some((c) => c.value === value) === true) {
          problems.add(`remove.choices[${i}].values`, `${label} is also listed in choices`);
          continue;
        }
        choicesPlan.remove.push(label);
        deletes.push(deleteOp('choice', T.choice, label, text(have['sys_id'])));
      }
    }
  });

  // Variables and sections removed (choices of a removed variable go first)
  for (const name of removeVars) {
    for (const rec of varsByName.get(name) ?? []) {
      for (const c of choicesByVar.get(text(rec['sys_id'])) ?? []) {
        const label = `${name}=${text(c['value'])}`;
        if (!choicesPlan.remove.includes(label)) choicesPlan.remove.push(label);
        deletes.push(deleteOp('choice', T.choice, label, text(c['sys_id'])));
      }
      deletes.push(deleteOp('variable', T.variable, name, text(rec['sys_id'])));
    }
    variablesPlan.remove.push(name);
  }
  for (const name of removeSections) {
    const node = parsedSections.find((p) => p.name === name);
    if (node === undefined) continue;
    sectionsPlan.remove.push(name);
    for (const [id, label] of [
      [node.startId, name],
      [node.splitId, node.splitName],
      [node.endId, node.endName],
    ] as const) {
      if (id !== undefined) deletes.push(deleteOp('section', T.variable, label ?? name, id));
    }
  }
  // Unmanaged lists hold what stays; drop what is removed.
  variablesPlan.unmanaged.splice(
    0,
    variablesPlan.unmanaged.length,
    ...variablesPlan.unmanaged.filter((n) => !removeVars.has(n)),
  );

  return { writes, deletes, byKind, reordered, opaque: parsed.opaque };
}

export function updateOp(
  kind: RecordKind,
  name: string,
  sysId: string,
  fields: FieldMap,
  reorderOnly = false,
): Op {
  return {
    kind,
    action: 'update',
    table: kind === 'choice' ? T.choice : T.variable,
    name,
    sysId,
    fields,
    ...(reorderOnly ? { reorderOnly: true } : {}),
  };
}

export function deleteOp(kind: RecordKind, table: string, name: string, sysId: string): Op {
  return { kind, action: 'delete', table, name, sysId };
}
