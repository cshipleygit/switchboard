/**
 * ATF step inputs (SPEC §11.1, §11.2): step configs and their input definitions, validation and
 * encoding of caller values by `internal_type`, decoding of stored values, and the
 * `sys_variable_value` write algorithm.
 *
 * Confirmed on the PDI (2026-11-22): inserting a `sys_atf_step` makes the platform create one
 * `sys_variable_value` row per input (defaults filled in); booleans are stored `1` / `0`;
 * `template_value` and `conditions` values end with `^EQ`; the glide_var body form
 * (`"inputs.<element>"`) is ignored by the Table API, so values are written to the rows
 * directly, which needs the "ATF step value ACLs" instance prerequisite (§11.5).
 *
 * Confirmed on the PDI (2026-11-23, M21): a step-output reference (data pill) only works at run
 * time when it also has a `sys_element_mapping` row: `table` = `var__m_atf_input_variable_<step
 * config sys_id>`, `field` = the input element, `id` = the step sys_id, `value` = the text with
 * the reference. The ATF UI writes these rows on save (an empty value for an input without a
 * reference); demo steps keep a reference input's own value row empty and the reference only in
 * the mapping. `writeStepMappings` writes them; reads lay non-empty mappings over the values.
 */
import { MAX_SCRIPT_VALUE_CHARS, MAX_TEXT_VALUE_CHARS } from '../validation/fields.js';
import {
  containsScript,
  freeTextQueryValue,
  validateEncodedQuery,
} from '../validation/encoded-query.js';
import { ValidationError } from '../validation/errors.js';
import { SYS_ID, fieldName, tableName } from '../validation/identifiers.js';
import {
  CATALOG_VARIABLE_TYPES,
  catalogVariables,
  encodeCatalogValue,
  nameCatalogValue,
  type CatalogVariables,
} from './atf-catalog.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { listRecords } from './paging.js';
import { resolveReference, type ReferenceTarget } from './references.js';
import { servicesFor } from './services.js';
import type { SnRecord } from './shape.js';
import { tableRecordUrl, tableUrl } from './urls.js';

export const STEP_TABLE = 'sys_atf_step';
export const VALUE_TABLE = 'sys_variable_value';
export const MAPPING_TABLE = 'sys_element_mapping';
const CONFIG_TABLE = 'sys_atf_step_config';
const INPUT_TABLE = 'atf_input_variable';
const CACHE_TTL_MS = 60 * 60 * 1000;

/** One input definition of a step config (`atf_input_variable`). */
export interface AtfInputDef {
  readonly sysId: string;
  readonly element: string;
  readonly label: string;
  readonly type: string;
  /** The referenced table of a `reference` input. */
  readonly reference: string;
  readonly mandatory: boolean;
  readonly defaultValue: string;
  readonly order: string;
  /** The input this one depends on (e.g. `table` for `field_values`), without `inputs.`. */
  readonly dependsOn: string;
}

export interface StepConfigDef {
  readonly sysId: string;
  readonly name: string;
  readonly environment: string;
  readonly category: string;
  readonly active: boolean;
  readonly deprecated: boolean;
  readonly inputs: readonly AtfInputDef[];
}

const text = (r: SnRecord, f: string): string => {
  const v = r[f];
  return typeof v === 'string' ? v : '';
};

/** Script-typed inputs (`script`, `script_plain`, ...) run code on the instance. */
export function isScriptType(type: string): boolean {
  return type.includes('script');
}

/** True when steps of this config run script (any script-typed input): needs `elevated`. */
export function runsScript(config: StepConfigDef): boolean {
  return config.inputs.some((i) => isScriptType(i.type));
}

// ---------------------------------------------------------------------------
// Step configs (cached per instance for an hour, SPEC §11.2 step 1)

interface CacheEntry<T> {
  readonly at: number;
  readonly value: T;
}

interface AtfCache {
  readonly configs: Map<string, CacheEntry<StepConfigDef>>;
  readonly choices: Map<string, CacheEntry<readonly AtfChoice[]>>;
}

const caches = new WeakMap<SnClient, AtfCache>();

function cacheFor(client: SnClient): AtfCache {
  let c = caches.get(client);
  if (c === undefined) {
    c = { configs: new Map(), choices: new Map() };
    caches.set(client, c);
  }
  return c;
}

function fresh<T>(entry: CacheEntry<T> | undefined): T | undefined {
  return entry !== undefined && Date.now() - entry.at < CACHE_TTL_MS ? entry.value : undefined;
}

const CONFIG_FIELDS = [
  'sys_id',
  'name',
  'step_env.name',
  'category.name',
  'active',
  'deprecated',
] as const;

const INPUT_FIELDS = [
  'sys_id',
  'element',
  'label',
  'internal_type',
  'reference',
  'mandatory',
  'default_value',
  'order',
  'dependent_on_field',
] as const;

function inputDef(r: SnRecord): AtfInputDef {
  return {
    sysId: text(r, 'sys_id'),
    element: text(r, 'element'),
    label: text(r, 'label'),
    type: text(r, 'internal_type'),
    reference: text(r, 'reference'),
    mandatory: text(r, 'mandatory') === 'true',
    defaultValue: text(r, 'default_value'),
    order: text(r, 'order'),
    dependsOn: text(r, 'dependent_on_field').replace(/^inputs\./, ''),
  };
}

/**
 * Resolves a step config by sys_id or exact name and loads its active input definitions.
 * `NOT_FOUND` / `REFERENCE_AMBIGUOUS` (several configs share the name).
 */
export async function loadStepConfig(
  client: SnClient,
  input: string,
  argument = 'stepConfig',
): Promise<StepConfigDef> {
  const cache = cacheFor(client);
  const key = input.trim();
  const hit = fresh(cache.configs.get(key));
  if (hit !== undefined) return hit;

  const query = SYS_ID.test(key) ? `sys_id=${key}` : `name=${freeTextQueryValue(key, argument)}`;
  const { records } = await listRecords(client, CONFIG_TABLE, {
    query: validateEncodedQuery(query, argument).query,
    fields: [...CONFIG_FIELDS],
    limit: 5,
  });
  if (records.length === 0) {
    throw new SnError('NOT_FOUND', `${argument}: no ATF step config matches "${key}"`, {
      hint: 'Use atf_step_config_list to find step types by name.',
    });
  }
  if (records.length > 1) {
    throw new SnError(
      'REFERENCE_AMBIGUOUS',
      `${argument}: ${records.length} ATF step configs are named "${key}"`,
      {
        hint: 'Pass the sys_id of the one you mean.',
        data: {
          candidates: records.map((r) => ({
            sysId: text(r, 'sys_id'),
            environment: text(r, 'step_env.name'),
            category: text(r, 'category.name'),
          })),
        },
      },
    );
  }
  const row = records[0] as SnRecord;
  const sysId = text(row, 'sys_id');
  const inputs = await listRecords(client, INPUT_TABLE, {
    query: `model=${sysId}^active=true^ORDERBYorder`,
    fields: [...INPUT_FIELDS],
    limit: 100,
  });
  const def: StepConfigDef = {
    sysId,
    name: text(row, 'name'),
    environment: text(row, 'step_env.name'),
    category: text(row, 'category.name'),
    active: text(row, 'active') !== 'false',
    deprecated: text(row, 'deprecated') === 'true',
    inputs: inputs.records.map(inputDef).filter((i) => i.element !== ''),
  };
  const entry = { at: Date.now(), value: def };
  cache.configs.set(key, entry);
  cache.configs.set(sysId, entry);
  return def;
}

export interface AtfChoice {
  readonly value: string;
  readonly label: string;
}

/**
 * The choice list of a choice input: `sys_choice` rows named
 * `var__m_atf_input_variable_<config sys_id>` with `element` = the input (PDI, 2026-11-22).
 */
export async function inputChoices(
  client: SnClient,
  configId: string,
  element: string,
): Promise<readonly AtfChoice[]> {
  const cache = cacheFor(client);
  const key = `${configId}.${element}`;
  const hit = fresh(cache.choices.get(key));
  if (hit !== undefined) return hit;
  const { records } = await listRecords(client, 'sys_choice', {
    query: `name=var__m_atf_input_variable_${configId}^element=${fieldName(element, 'inputs')}^inactive=false^language=en^ORDERBYsequence`,
    fields: ['value', 'label'],
    limit: 200,
  });
  const list = records
    .map((r) => ({ value: text(r, 'value'), label: text(r, 'label') }))
    .filter((c) => c.value !== '');
  cache.choices.set(key, { at: Date.now(), value: list });
  return list;
}

// ---------------------------------------------------------------------------
// Encoding caller values (SPEC §11.2 step 2)

/** `{{step['<sys_id>'].<element>}}`: an earlier step's output. */
export const STEP_REF = /\{\{step\['([0-9a-f]{32})'\]\.([a-z0-9_]+)\}\}/g;
const STEP_REF_EXACT = /^\{\{step\['([0-9a-f]{32})'\]\.([a-z0-9_]+)\}\}$/;

/** Checks every `{{...}}` in `value` is a step-output reference to a step of the same test. */
function checkStepRefs(value: string, steps: ReadonlySet<string>, argument: string): void {
  const opens = value.split('{{').length - 1;
  const refs = [...value.matchAll(STEP_REF)];
  if (opens !== refs.length || value.split('}}').length - 1 !== refs.length) {
    throw new ValidationError(
      argument,
      "a {{...}} value must be a step output reference: {{step['<step sys_id>'].<output>}}",
    );
  }
  for (const ref of refs) {
    if (!steps.has(ref[1] as string)) {
      throw new ValidationError(
        argument,
        `refers to step ${ref[1] as string}, which is not a step of this test`,
      );
    }
  }
}

/** Raw caller values: a string, number, boolean or null, or an object for `template_value`. */
export type InputValue =
  string | number | boolean | null | Readonly<Record<string, string | number | boolean | null>>;

export interface EncodedValue {
  readonly def: AtfInputDef;
  /** The string stored in `sys_variable_value.value`. */
  readonly value: string;
}

export interface EncodeOptions {
  /** On add: mandatory inputs without a default must be given. */
  readonly requireMandatory: boolean;
  /** Steps of the same test (sys_ids), for step-output references. */
  readonly testSteps: ReadonlySet<string>;
  /**
   * The step's stored values (element → raw value), when it already exists: catalog variable
   * names are resolved against its stored `catalog_item` when the call doesn't give one.
   */
  readonly stored?: () => Promise<Readonly<Record<string, string>>>;
}

/** The user table's match fields (SPEC §7.5); other tables match on their display field. */
const KNOWN_REFERENCES: Readonly<Record<string, readonly string[]>> = {
  sys_user: ['user_name', 'email', 'name'],
  sys_user_group: ['name'],
};

async function referenceTarget(client: SnClient, table: string): Promise<ReferenceTarget | null> {
  const known = KNOWN_REFERENCES[table];
  if (known !== undefined) return { table, matchFields: known };
  const chain = await servicesFor(client).classifier.hierarchy(table);
  const { records } = await listRecords(client, 'sys_dictionary', {
    query: `nameIN${chain.join(',')}^display=true`,
    fields: ['element'],
    limit: 5,
  });
  const field = records.map((r) => text(r, 'element')).find((e) => e !== '');
  return field === undefined ? null : { table, matchFields: [field] };
}

function asText(value: InputValue, argument: string, max = MAX_TEXT_VALUE_CHARS): string {
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (value === null) return '';
  if (typeof value !== 'string') throw new ValidationError(argument, 'must be a string');
  if (value.length > max) throw new ValidationError(argument, `must be at most ${max} characters`);
  return value;
}

/** `field=value^field2=value2^EQ` from an object (SPEC §11.1). */
function encodeTemplate(value: InputValue, steps: ReadonlySet<string>, argument: string): string {
  if (value === null || typeof value !== 'object') {
    throw new ValidationError(argument, 'must be an object of field name to value');
  }
  const entries = Object.entries(value);
  if (entries.length > 100) throw new ValidationError(argument, 'must have at most 100 fields');
  const parts = entries.map(([k, v]) => {
    const field = fieldName(k, `${argument}.${k}`);
    const s = asText(v, `${argument}.${k}`);
    if (s.includes('^') || /[\r\n]/.test(s)) {
      throw new ValidationError(`${argument}.${k}`, 'must not contain ^ or line breaks');
    }
    if (containsScript(s)) {
      throw new ValidationError(`${argument}.${k}`, 'must not contain javascript:');
    }
    if (s.includes('{{') || s.includes('}}')) checkStepRefs(s, steps, `${argument}.${k}`);
    return `${field}=${s}`;
  });
  return parts.length === 0 ? '' : `${parts.join('^')}^EQ`;
}

/** An encoded query, stored with a trailing `^EQ`. */
function encodeConditions(value: InputValue, steps: ReadonlySet<string>, argument: string): string {
  let q = asText(value, argument).trim();
  if (q === '') return '';
  if (q.endsWith('^EQ')) q = q.slice(0, -3);
  if (q.includes('{{') || q.includes('}}')) checkStepRefs(q, steps, argument);
  // Step references hold quotes and brackets, which are fine inside a value.
  return `${validateEncodedQuery(q, argument).query}^EQ`;
}

async function encodeOne(
  client: SnClient,
  config: StepConfigDef,
  def: AtfInputDef,
  value: InputValue,
  steps: ReadonlySet<string>,
): Promise<string> {
  const argument = `inputs.${def.element}`;
  switch (def.type) {
    case 'boolean': {
      if (typeof value === 'boolean') return value ? '1' : '0';
      if (value === 'true' || value === '1') return '1';
      if (value === 'false' || value === '0') return '0';
      throw new ValidationError(argument, 'must be true or false');
    }
    case 'integer': {
      const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
      if (typeof n !== 'number' || !Number.isInteger(n)) {
        throw new ValidationError(argument, 'must be an integer');
      }
      return String(n);
    }
    case 'table_name': {
      const t = tableName(asText(value, argument), argument);
      await servicesFor(client).classifier.hierarchy(t);
      return t;
    }
    case 'reference':
    case 'document_id': {
      const s = asText(value, argument).trim();
      if (s === '') return '';
      if (STEP_REF_EXACT.test(s)) {
        checkStepRefs(s, steps, argument);
        return s;
      }
      if (SYS_ID.test(s)) return s;
      if (def.type === 'document_id' || def.reference === '') {
        throw new ValidationError(argument, 'must be a sys_id or a step output reference');
      }
      const target = await referenceTarget(client, tableName(def.reference, argument));
      if (target === null) {
        throw new ValidationError(argument, `must be a sys_id of a ${def.reference} record`);
      }
      return (await resolveReference(client, target, s, argument)).sysId;
    }
    case 'template_value':
      return encodeTemplate(value, steps, argument);
    case 'conditions':
      return encodeConditions(value, steps, argument);
    case 'choice': {
      const s = asText(value, argument);
      const choices = await inputChoices(client, config.sysId, def.element);
      if (choices.length > 0 && s !== '' && !choices.some((c) => c.value === s)) {
        throw new SnError(
          'CHOICE_UNKNOWN',
          `${argument}: "${s}" is not a choice of ${def.label || def.element}`,
          { data: { argument, choices: choices.map((c) => c.value) } },
        );
      }
      return s;
    }
    default: {
      if (isScriptType(def.type)) return asText(value, argument, MAX_SCRIPT_VALUE_CHARS);
      if (value !== null && typeof value === 'object') {
        throw new ValidationError(argument, 'must be a string, number or boolean');
      }
      const s = asText(value, argument);
      if (s.includes('{{') || s.includes('}}')) checkStepRefs(s, steps, argument);
      return s;
    }
  }
}

/**
 * Validates and encodes `inputs` against the config (SPEC §11.2 step 2): every key must be an
 * input of the config; on add, every mandatory input without a default must be given.
 */
export async function encodeInputs(
  client: SnClient,
  config: StepConfigDef,
  inputs: Readonly<Record<string, InputValue>>,
  options: EncodeOptions,
): Promise<EncodedValue[]> {
  const byElement = new Map(config.inputs.map((i) => [i.element, i]));
  for (const key of Object.keys(inputs)) {
    if (!byElement.has(key)) {
      throw new ValidationError(
        `inputs.${key}`,
        `is not an input of "${config.name}" (inputs: ${config.inputs.map((i) => i.element).join(', ') || 'none'})`,
      );
    }
  }
  if (options.requireMandatory) {
    const missing = config.inputs
      .filter((i) => i.mandatory && i.defaultValue === '' && !(i.element in inputs))
      .map((i) => i.element);
    if (missing.length > 0) {
      throw new SnError(
        'VALIDATION_ERROR',
        `inputs: "${config.name}" needs ${missing.join(', ')}`,
        { data: { argument: 'inputs', missing } },
      );
    }
  }
  const out: EncodedValue[] = [];
  const catalogDefs: AtfInputDef[] = [];
  for (const def of config.inputs) {
    if (!(def.element in inputs)) continue;
    if (CATALOG_VARIABLE_TYPES.has(def.type)) {
      catalogDefs.push(def);
      continue;
    }
    const value = await encodeOne(
      client,
      config,
      def,
      inputs[def.element] as InputValue,
      options.testSteps,
    );
    out.push({ def, value });
  }
  if (catalogDefs.length > 0) {
    // Variable names resolve against the step's catalog item (and variable set): this call's
    // values first, else the stored ones.
    const given = (element: string) => out.find((v) => v.def.element === element)?.value;
    const stored = options.stored === undefined ? {} : await options.stored();
    const item = given('catalog_item') ?? stored['catalog_item'] ?? '';
    const set = given('variable_set') ?? stored['variable_set'];
    const vars = SYS_ID.test(item) ? await catalogVariables(client, item, set) : undefined;
    for (const def of catalogDefs) {
      const argument = `inputs.${def.element}`;
      const value = encodeCatalogValue(def.type, inputs[def.element], vars, argument, (v) =>
        checkStepRefs(v, options.testSteps, argument),
      );
      out.push({ def, value });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Decoding stored values

/** Reads a stored value back into the caller's form. */
export function decodeValue(type: string, value: string): unknown {
  switch (type) {
    case 'boolean':
      return value === '' ? null : value === '1' || value === 'true';
    case 'template_value': {
      if (value === '') return {};
      const out: Record<string, string> = {};
      for (const part of value.split('^')) {
        if (part === 'EQ' || part === '') continue;
        const i = part.indexOf('=');
        if (i <= 0) continue;
        out[part.slice(0, i)] = part.slice(i + 1);
      }
      return out;
    }
    case 'variable_template_value': {
      // An object of variable name (or IO:<sys_id>) to value, like template_value.
      if (value === '' || value === 'EQ') return {};
      const out: Record<string, string> = {};
      for (const part of value.split('^')) {
        if (part === 'EQ' || part === '') continue;
        const i = part.indexOf('=');
        if (i <= 0) continue;
        out[part.slice(0, i)] = part.slice(i + 1);
      }
      return out;
    }
    case 'conditions':
    case 'variable_conditions':
      return value.endsWith('^EQ') ? value.slice(0, -3) : value === 'EQ' ? '' : value;
    default:
      return value;
  }
}

export interface StoredValue {
  readonly rowId: string;
  readonly stepId: string;
  readonly variable: string;
  readonly element: string;
  readonly type: string;
  readonly value: string;
}

/** The `sys_element_mapping.table` of a step config's inputs. */
export const mappingTable = (configId: string): string => `var__m_atf_input_variable_${configId}`;

/** Holds a step-output reference (non-global copy of `STEP_REF`, safe for `.test`). */
export const hasStepRef = (value: string): boolean => HAS_STEP_REF.test(value);
const HAS_STEP_REF = /\{\{step\['[0-9a-f]{32}'\]\.[a-z0-9_]+\}\}/;

interface MappingRow {
  readonly rowId: string;
  readonly stepId: string;
  readonly table: string;
  readonly field: string;
  readonly value: string;
}

async function readMappings(client: SnClient, stepIds: readonly string[]): Promise<MappingRow[]> {
  const { records } = await listRecords(client, MAPPING_TABLE, {
    query: `idIN${stepIds.join(',')}^tableSTARTSWITHvar__m_atf_input_variable_`,
    fields: ['sys_id', 'id', 'table', 'field', 'value'],
    limit: 2000,
  });
  return records
    .map((r) => ({
      rowId: text(r, 'sys_id'),
      stepId: text(r, 'id'),
      table: text(r, 'table'),
      field: text(r, 'field'),
      value: text(r, 'value'),
    }))
    .filter((m) => stepIds.includes(m.stepId));
}

/**
 * The stored values of `stepIds` (chunks of 50 steps). With `withMappings` (the default), a
 * non-empty `sys_element_mapping` value replaces the stored one (that is where the platform
 * keeps step-output references); a refused mapping read leaves the stored values as they are.
 */
export async function readStepValues(
  client: SnClient,
  stepIds: readonly string[],
  withMappings = true,
): Promise<StoredValue[]> {
  const out: StoredValue[] = [];
  for (let i = 0; i < stepIds.length; i += 50) {
    const chunk = stepIds.slice(i, i + 50);
    const { records } = await listRecords(client, VALUE_TABLE, {
      query: `document=${STEP_TABLE}^document_keyIN${chunk.join(',')}^ORDERBYorder`,
      fields: [
        'sys_id',
        'document_key',
        'variable',
        'variable.element',
        'variable.internal_type',
        'value',
      ],
      limit: 2000,
    });
    for (const r of records) {
      const stepId = text(r, 'document_key');
      if (!chunk.includes(stepId)) continue;
      out.push({
        rowId: text(r, 'sys_id'),
        stepId,
        variable: text(r, 'variable'),
        element: text(r, 'variable.element'),
        type: text(r, 'variable.internal_type'),
        value: text(r, 'value'),
      });
    }
    if (!withMappings) continue;
    let mappings: MappingRow[];
    try {
      mappings = await readMappings(client, chunk);
    } catch (err) {
      if (err instanceof SnError && err.code === 'SN_FORBIDDEN') continue;
      throw err;
    }
    const byKey = new Map(
      mappings.filter((m) => m.value !== '').map((m) => [`${m.stepId}:${m.field}`, m.value]),
    );
    for (const [i, v] of out.entries()) {
      const mapped = byKey.get(`${v.stepId}:${v.element}`);
      if (mapped !== undefined) out[i] = { ...v, value: mapped };
    }
  }
  return withMappings ? nameCatalogValues(client, out) : out;
}

/** Turns `IO:<sys_id>` in catalog variable inputs back into variable names (best effort). */
async function nameCatalogValues(client: SnClient, values: StoredValue[]): Promise<StoredValue[]> {
  const steps = new Set(
    values
      .filter((v) => CATALOG_VARIABLE_TYPES.has(v.type) && v.value.includes('IO:'))
      .map((v) => v.stepId),
  );
  if (steps.size === 0) return values;
  const byItem = new Map<string, CatalogVariables>();
  const out = [...values];
  for (const stepId of steps) {
    const of = (element: string) =>
      values.find((v) => v.stepId === stepId && v.element === element)?.value ?? '';
    const item = of('catalog_item');
    if (!SYS_ID.test(item)) continue;
    const set = of('variable_set');
    const key = `${item}:${set}`;
    let vars = byItem.get(key);
    if (vars === undefined) {
      try {
        vars = await catalogVariables(client, item, set);
      } catch (err) {
        if (err instanceof SnError && err.code === 'SN_FORBIDDEN') continue;
        throw err;
      }
      byItem.set(key, vars);
    }
    for (const [i, v] of out.entries()) {
      if (v.stepId === stepId && CATALOG_VARIABLE_TYPES.has(v.type)) {
        out[i] = { ...v, value: nameCatalogValue(v.value, vars) };
      }
    }
  }
  return out;
}

/** Stored values of one step as `{ element: decoded value }`, cut at `maxChars` per value. */
export function inputsOf(
  values: readonly StoredValue[],
  stepId: string,
  maxChars: number,
): { inputs: Record<string, unknown>; truncated: string[] } {
  const inputs: Record<string, unknown> = {};
  const truncated: string[] = [];
  for (const v of values) {
    if (v.stepId !== stepId || v.element === '') continue;
    let raw = v.value;
    if (raw.length > maxChars) {
      raw = `${raw.slice(0, maxChars)}…[truncated ${raw.length - maxChars} chars]`;
      truncated.push(v.element);
      inputs[v.element] = raw;
      continue;
    }
    inputs[v.element] = decodeValue(v.type, raw);
  }
  return { inputs, truncated };
}

/** Mandatory inputs of the config whose stored value is empty. */
export function missingMandatory(
  config: StepConfigDef,
  values: readonly StoredValue[],
  stepId: string,
): string[] {
  const stored = new Map(
    values.filter((v) => v.stepId === stepId).map((v) => [v.variable, v.value]),
  );
  return config.inputs
    .filter((i) => i.mandatory && (stored.get(i.sysId) ?? '').trim() === '')
    .map((i) => i.element);
}

// ---------------------------------------------------------------------------
// Writing values (SPEC §11.2 step 4)

export interface WriteValuesResult {
  readonly written: readonly string[];
  readonly unchanged: readonly string[];
}

/** Thrown when a value write gets a 403 (the ATF step value ACLs are missing). */
export class InputsForbidden extends Error {
  constructor(
    readonly written: readonly string[],
    readonly notWritten: readonly string[],
    readonly forbidden: SnError,
  ) {
    super('ATF step input values could not be written (403 on sys_variable_value)');
    this.name = 'InputsForbidden';
  }
}

/**
 * PATCHes the `sys_variable_value` rows the platform created for the step (POST only for a
 * missing row). Skips values that are already stored. A 403 throws `InputsForbidden`.
 */
export async function writeStepValues(
  client: SnClient,
  stepId: string,
  values: readonly EncodedValue[],
): Promise<WriteValuesResult> {
  if (values.length === 0) return { written: [], unchanged: [] };
  const existing = await readStepValues(client, [stepId], false);
  const byVariable = new Map(existing.map((v) => [v.variable, v]));
  const written: string[] = [];
  const unchanged: string[] = [];
  for (const [index, { def, value }] of values.entries()) {
    const row = byVariable.get(def.sysId);
    try {
      if (row !== undefined) {
        if (row.value === value) {
          unchanged.push(def.element);
          continue;
        }
        await client.request(
          'PATCH',
          tableRecordUrl(client.origin, VALUE_TABLE, row.rowId, { sysparm_fields: 'sys_id' }),
          { kind: 'record', body: { json: { value } } },
        );
      } else {
        await client.request(
          'POST',
          tableUrl(client.origin, VALUE_TABLE, { sysparm_fields: 'sys_id' }),
          {
            body: {
              json: {
                document: STEP_TABLE,
                document_key: stepId,
                variable: def.sysId,
                value,
                ...(def.order === '' ? {} : { order: def.order }),
              },
            },
          },
        );
      }
      written.push(def.element);
    } catch (err) {
      if (err instanceof SnError && err.code === 'SN_FORBIDDEN') {
        throw new InputsForbidden(
          written,
          values.slice(index).map((v) => v.def.element),
          err,
        );
      }
      throw err;
    }
  }
  return { written, unchanged };
}

/**
 * Keeps the step's `sys_element_mapping` rows in line with `values` (see the module note): a
 * value with a step-output reference gets a row holding it (created or updated); an existing
 * row of a value without one is emptied. Returns the elements whose mapping changed. A 403
 * throws `InputsForbidden` (the mapping table has no ACLs on a stock instance; admin passes).
 */
export async function writeStepMappings(
  client: SnClient,
  stepId: string,
  configId: string,
  values: readonly EncodedValue[],
): Promise<string[]> {
  const table = mappingTable(configId);
  const existing = (await readMappings(client, [stepId])).filter((m) => m.table === table);
  const byField = new Map(existing.map((m) => [m.field, m]));
  const changed: string[] = [];
  for (const [index, { def, value }] of values.entries()) {
    const row = byField.get(def.element);
    const target = HAS_STEP_REF.test(value) ? value : '';
    if (row === undefined && target === '') continue;
    if (row !== undefined && row.value === target) continue;
    try {
      if (row !== undefined) {
        await client.request(
          'PATCH',
          tableRecordUrl(client.origin, MAPPING_TABLE, row.rowId, { sysparm_fields: 'sys_id' }),
          { kind: 'record', body: { json: { value: target } } },
        );
      } else {
        await client.request(
          'POST',
          tableUrl(client.origin, MAPPING_TABLE, { sysparm_fields: 'sys_id' }),
          { body: { json: { table, field: def.element, id: stepId, value: target } } },
        );
      }
      changed.push(def.element);
    } catch (err) {
      if (err instanceof SnError && err.code === 'SN_FORBIDDEN') {
        // The value rows are already written; the references from here on have no mapping.
        throw new InputsForbidden(
          values.map((v) => v.def.element).filter((e) => e !== def.element),
          values
            .slice(index)
            .filter((v) => HAS_STEP_REF.test(v.value))
            .map((v) => v.def.element),
          err,
        );
      }
      throw err;
    }
  }
  return changed;
}

/**
 * Deletes the `sys_element_mapping` rows of a deleted step: the platform does not remove them
 * with the step (PDI, 2026-11-23). Returns how many were deleted and how many are left (a
 * refused read or delete leaves them).
 */
export async function removeStepMappings(
  client: SnClient,
  stepId: string,
): Promise<{ deleted: number; left: number }> {
  let rows: MappingRow[];
  try {
    rows = await readMappings(client, [stepId]);
  } catch (err) {
    if (err instanceof SnError && err.code === 'SN_FORBIDDEN') return { deleted: 0, left: 0 };
    throw err;
  }
  let deleted = 0;
  for (const row of rows) {
    try {
      await client.request('DELETE', tableRecordUrl(client.origin, MAPPING_TABLE, row.rowId), {
        kind: 'record',
      });
      deleted += 1;
    } catch (err) {
      if (!(err instanceof SnError) || !['SN_FORBIDDEN', 'NOT_FOUND'].includes(err.code)) throw err;
    }
  }
  return { deleted, left: rows.length - deleted };
}

export const INPUTS_FORBIDDEN_HINT =
  'An admin must add two allow ACLs on sys_variable_value (operations create and write, condition Document is sys_atf_step, roles atf_test_designer and atf_test_admin); see the README. Without them, add steps without inputs and fill the values in the ATF UI.';
