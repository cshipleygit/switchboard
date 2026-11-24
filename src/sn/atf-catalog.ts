/**
 * Catalog variables in ATF step inputs (SPEC §11.2): the Service Catalog steps store variables
 * as `IO:<item_option_new sys_id>` (PDI, 2026-11-23): Set Variable Values
 * (`variable_template_value`) as `IO:<id>=value^…^EQ`, Validate Variable Values
 * (`variable_conditions`) as an encoded query on `IO:<id>` fields ending `^EQ`. Callers may name
 * the variables instead; the names are resolved against the variables of the step's
 * `catalog_item` (its own and those of its variable sets, plus the step's `variable_set`).
 * Reads turn `IO:<id>` back into names.
 */
import { containsScript, OPERATORS } from '../validation/encoded-query.js';
import { ValidationError } from '../validation/errors.js';
import { SYS_ID } from '../validation/identifiers.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { listRecords } from './paging.js';
import type { SnRecord } from './shape.js';

/** Input types whose values name catalog variables. */
export const CATALOG_VARIABLE_TYPES: ReadonlySet<string> = new Set([
  'variable_template_value',
  'variable_conditions',
]);

/** A catalog variable name (`item_option_new.name`); demo names mix case. */
const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,99}$/;
const IO_FIELD = /^IO:([0-9a-f]{32})$/;
/** Operators, longest first, so `!=` wins over `=` and `NOT LIKE` over `LIKE`. */
const OPS = [...OPERATORS].sort((a, b) => b.length - a.length);

const text = (r: SnRecord, f: string): string => {
  const v = r[f];
  return typeof v === 'string' ? v : '';
};

export interface CatalogVariables {
  /** name → sys_ids (more than one: the name is ambiguous). */
  readonly byName: ReadonlyMap<string, readonly string[]>;
  /** sys_id → name. */
  readonly byId: ReadonlyMap<string, string>;
}

/**
 * The active variables of a catalog item: its own, those of the variable sets linked to it
 * (`io_set_item`) and those of `extraSetId` (the step's `variable_set` input).
 */
export async function catalogVariables(
  client: SnClient,
  itemId: string,
  extraSetId?: string,
): Promise<CatalogVariables> {
  const links = await listRecords(client, 'io_set_item', {
    query: `sc_cat_item=${itemId}`,
    fields: ['variable_set'],
    limit: 100,
  });
  const sets = new Set(
    links.records.map((r) => text(r, 'variable_set')).filter((s) => SYS_ID.test(s)),
  );
  if (extraSetId !== undefined && SYS_ID.test(extraSetId)) sets.add(extraSetId);
  const query =
    sets.size === 0
      ? `cat_item=${itemId}^active=true`
      : `cat_item=${itemId}^ORvariable_setIN${[...sets].join(',')}^active=true`;
  const { records } = await listRecords(client, 'item_option_new', {
    query,
    fields: ['sys_id', 'name'],
    limit: 1000,
  });
  const byName = new Map<string, string[]>();
  const byId = new Map<string, string>();
  for (const r of records) {
    const id = text(r, 'sys_id');
    const name = text(r, 'name');
    if (!SYS_ID.test(id) || name === '') continue;
    byId.set(id, name);
    byName.set(name, [...(byName.get(name) ?? []), id]);
  }
  return { byName, byId };
}

function resolveName(vars: CatalogVariables, name: string, argument: string): string {
  const ids = vars.byName.get(name);
  if (ids === undefined) {
    throw new SnError('NOT_FOUND', `${argument}: the catalog item has no variable "${name}"`, {
      data: { argument, variables: [...vars.byName.keys()].sort().slice(0, 100) },
    });
  }
  if (ids.length > 1) {
    throw new SnError(
      'REFERENCE_AMBIGUOUS',
      `${argument}: ${ids.length} variables of the catalog item are named "${name}"`,
      {
        hint: 'Use IO:<variable sys_id> for the one you mean.',
        data: { argument, candidates: ids },
      },
    );
  }
  return ids[0] as string;
}

interface Term {
  readonly prefix: string;
  readonly field: string;
  readonly op: string;
  /** The value after the operator. */
  readonly value: string;
}

/**
 * Splits one `^`-separated term into prefix (`OR` / `NQ`), field, operator and value. Operators
 * such as `LIKE` are letters too, so a name field is the longest known variable name followed by
 * an operator; without a match the shortest identifier before an operator is returned (for the
 * error message).
 */
function splitTerm(
  term: string,
  vars: CatalogVariables | undefined,
  ops: readonly string[],
): Term | null {
  const names =
    vars === undefined ? [] : [...vars.byName.keys()].sort((x, y) => y.length - x.length);
  const opAt = (rest: string) => ops.find((o) => rest.startsWith(o));
  for (const prefix of ['', 'OR', 'NQ']) {
    if (!term.startsWith(prefix)) continue;
    const body = term.slice(prefix.length);
    const io = /^IO:[0-9a-f]{32}/.exec(body)?.[0];
    const candidates = io !== undefined ? [io] : names.filter((n) => body.startsWith(n));
    for (const field of candidates) {
      const op = opAt(body.slice(field.length));
      if (op !== undefined) {
        return { prefix, field, op, value: body.slice(field.length + op.length) };
      }
    }
  }
  const m = /^(OR|NQ)?([A-Za-z_][A-Za-z0-9_]*?)(?=[=!<>]|[A-Z]{2})/.exec(term);
  if (m === null) return null;
  const rest = term.slice(m[0].length);
  const op = opAt(rest);
  return op === undefined
    ? null
    : { prefix: m[1] ?? '', field: m[2] as string, op, value: rest.slice(op.length) };
}

function checkValue(value: string, argument: string, checkRefs: (v: string) => void): void {
  if (/[\r\n]/.test(value)) throw new ValidationError(argument, 'must not contain line breaks');
  if (containsScript(value)) throw new ValidationError(argument, 'must not contain javascript:');
  if (value.includes('{{') || value.includes('}}')) checkRefs(value);
}

/**
 * Encodes a `variable_template_value` or `variable_conditions` value. An object maps variable
 * names (or `IO:<sys_id>`) to values (equality for conditions); a string is an encoded query /
 * template whose field names may be variable names or `IO:<sys_id>`. `vars` is undefined when
 * the step has no catalog item; then only `IO:<sys_id>` fields are accepted.
 */
export function encodeCatalogValue(
  type: string,
  value: unknown,
  vars: CatalogVariables | undefined,
  argument: string,
  checkRefs: (v: string) => void,
): string {
  const field = (name: string, arg: string): string => {
    const io = IO_FIELD.exec(name);
    if (io !== null) return name;
    if (!VARIABLE_NAME.test(name)) {
      throw new ValidationError(arg, `"${name}" is not a variable name or IO:<sys_id>`);
    }
    if (vars === undefined) {
      throw new ValidationError(arg, 'give catalog_item on the same step to use variable names');
    }
    return `IO:${resolveName(vars, name, arg)}`;
  };

  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const entries = Object.entries(value as Record<string, unknown>);
    if (entries.length > 100)
      throw new ValidationError(argument, 'must have at most 100 variables');
    const parts = entries.map(([k, v]) => {
      const arg = `${argument}.${k}`;
      if (v !== null && !['string', 'number', 'boolean'].includes(typeof v)) {
        throw new ValidationError(arg, 'must be a string, number or boolean');
      }
      const s = v === null ? '' : String(v);
      if (s.includes('^')) throw new ValidationError(arg, 'must not contain ^');
      checkValue(s, arg, checkRefs);
      return `${field(k, arg)}=${s}`;
    });
    return parts.length === 0 ? '' : `${parts.join('^')}^EQ`;
  }
  if (typeof value !== 'string') {
    throw new ValidationError(argument, 'must be an object of variable name to value, or a string');
  }
  let q = value.trim();
  if (q === '' || q === 'EQ') return '';
  if (q.endsWith('^EQ')) q = q.slice(0, -3);
  if (q.length > 10_000) throw new ValidationError(argument, 'must be at most 10000 characters');
  const ops = type === 'variable_template_value' ? ['='] : OPS;
  const terms = q.split('^').map((term, i) => {
    const arg = `${argument} (term ${i + 1})`;
    const parts = splitTerm(term, vars, ops);
    if (parts === null) {
      throw new ValidationError(arg, `"${term.slice(0, 60)}" is not <variable><operator><value>`);
    }
    if (type === 'variable_template_value' && parts.prefix !== '') {
      throw new ValidationError(arg, 'OR / NQ are not allowed in variable values');
    }
    checkValue(parts.value, arg, checkRefs);
    return `${parts.prefix}${field(parts.field, arg)}${parts.op}${parts.value}`;
  });
  return `${terms.join('^')}^EQ`;
}

/** Replaces `IO:<sys_id>` fields with variable names (unknown or ambiguous ones stay). */
export function nameCatalogValue(value: string, vars: CatalogVariables): string {
  return value.replace(/IO:([0-9a-f]{32})/g, (whole, id: string) => {
    const name = vars.byId.get(id);
    return name !== undefined && vars.byName.get(name)?.length === 1 ? name : whole;
  });
}
