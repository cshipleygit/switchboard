/**
 * Encoded-query matching for the fake instance (SPEC §15.4). It tokenises with the server's own
 * validator, then evaluates the conditions the way ServiceNow does: `^` is AND, `^OR` joins the
 * condition before it, `^NQ` starts a new query that is ORed with the others. Operators the fake
 * doesn't know throw `UnsupportedQuery`, so a task can never pass on a filter that was ignored.
 */
import { validateEncodedQuery, type QueryToken } from '../../src/validation/encoded-query.js';

export class UnsupportedQuery extends Error {}

type Condition = Extract<QueryToken, { kind: 'condition' }>;

export interface ParsedQuery {
  /** Groups ORed together (`^NQ`); each group is ANDed clauses; each clause is ORed conditions. */
  readonly groups: readonly (readonly (readonly Condition[])[])[];
  readonly orderBy: readonly { readonly field: string; readonly descending: boolean }[];
}

export function parseQuery(query: string): ParsedQuery {
  const { tokens } = validateEncodedQuery(query, 'sysparm_query');
  const groups: Condition[][][] = [[]];
  const orderBy: { field: string; descending: boolean }[] = [];
  for (const token of tokens) {
    if (token.kind === 'orderby') {
      orderBy.push({ field: token.field, descending: token.descending });
      continue;
    }
    if (token.kind !== 'condition') continue;
    if (token.join === 'nq') groups.push([]);
    const group = groups[groups.length - 1] as Condition[][];
    const last = group[group.length - 1];
    if (token.join === 'or' && last !== undefined) last.push(token);
    else group.push([token]);
  }
  return { groups, orderBy };
}

/** Reads a (possibly dot-walked) field of a row as its raw string value. */
export type FieldReader = (field: string) => string;

const NUMBER = /^-?\d+(\.\d+)?$/;

function compare(a: string, b: string): number {
  if (NUMBER.test(a) && NUMBER.test(b)) return Number(a) - Number(b);
  return a < b ? -1 : a > b ? 1 : 0;
}

function equals(actual: string, expected: string): boolean {
  // ServiceNow treats an empty boolean as false.
  if (expected === 'false' && actual === '') return true;
  return actual === expected;
}

function test(c: Condition, read: FieldReader, resolveValue: (v: string) => string): boolean {
  const actual = read(c.field);
  const value = resolveValue(c.value);
  const lower = actual.toLowerCase();
  const needle = value.toLowerCase();
  switch (c.operator) {
    case '=':
      return equals(actual, value);
    case '!=':
      return !equals(actual, value);
    case '>':
      return compare(actual, value) > 0;
    case '>=':
      return compare(actual, value) >= 0;
    case '<':
      return compare(actual, value) < 0;
    case '<=':
      return compare(actual, value) <= 0;
    case 'LIKE':
      return lower.includes(needle);
    case 'NOT LIKE':
      return !lower.includes(needle);
    case 'STARTSWITH':
      return lower.startsWith(needle);
    case 'ENDSWITH':
      return lower.endsWith(needle);
    case 'IN':
      return value.split(',').includes(actual);
    case 'NOT IN':
      return !value.split(',').includes(actual);
    case 'ISEMPTY':
    case 'EMPTYSTRING':
      return actual === '';
    case 'ISNOTEMPTY':
      return actual !== '';
    case 'ANYTHING':
      return true;
    default:
      throw new UnsupportedQuery(`the fake instance does not support the ${c.operator} operator`);
  }
}

export function matches(
  parsed: ParsedQuery,
  read: FieldReader,
  resolveValue: (v: string) => string,
): boolean {
  return parsed.groups.some((group) =>
    group.every((clause) => clause.some((c) => test(c, read, resolveValue))),
  );
}

export function sortRows<T>(
  rows: readonly T[],
  orderBy: ParsedQuery['orderBy'],
  readerOf: (row: T) => FieldReader,
): T[] {
  if (orderBy.length === 0) return [...rows];
  return [...rows].sort((a, b) => {
    for (const { field, descending } of orderBy) {
      const d = compare(readerOf(a)(field), readerOf(b)(field));
      if (d !== 0) return descending ? -d : d;
    }
    return 0;
  });
}
