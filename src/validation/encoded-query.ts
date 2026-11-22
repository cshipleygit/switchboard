/**
 * Encoded query validation (SPEC §10.2). Pure functions, no I/O.
 *
 * An encoded query is split on `^` into segments. A segment is one of:
 *   `EQ`                            end of query (last segment only)
 *   `ORDERBY<field>` / `ORDERBYDESC<field>` / `GROUPBY<field>`
 *   `[OR|NQ]<field><OPERATOR><value>`  a condition (OR/NQ never on the first segment)
 */
import { ValidationError, quote } from './errors.js';
import { fieldName, freeText, sysId } from './identifiers.js';

export const MAX_QUERY_CHARS = 4000;

export const OPERATORS = [
  '=',
  '!=',
  '>',
  '>=',
  '<',
  '<=',
  'LIKE',
  'NOT LIKE',
  'STARTSWITH',
  'ENDSWITH',
  'IN',
  'NOT IN',
  'ISEMPTY',
  'ISNOTEMPTY',
  'ANYTHING',
  'EMPTYSTRING',
  'BETWEEN',
  'SAMEAS',
  'NSAMEAS',
  'GT_FIELD',
  'LT_FIELD',
  'GT_OR_EQUALS_FIELD',
  'LT_OR_EQUALS_FIELD',
  'ON',
  'NOTON',
  'DATEPART',
  'RELATIVEGT',
  'RELATIVELT',
  'RELATIVEGE',
  'RELATIVELE',
  'RELATIVEEE',
  'MORETHAN',
  'LESSTHAN',
  'DYNAMIC',
  'INSTANCEOF',
  'VALCHANGES',
  'CHANGESFROM',
  'CHANGESTO',
] as const;
export type Operator = (typeof OPERATORS)[number];

/** Longest first, so `<=` wins over `<` and `NOTON` over `ON`. */
const OPERATORS_LONGEST_FIRST: readonly Operator[] = [...OPERATORS].sort(
  (a, b) => b.length - a.length,
);

/** Operators that take no value. */
const UNARY = new Set<Operator>(['ISEMPTY', 'ISNOTEMPTY', 'ANYTHING', 'EMPTYSTRING', 'VALCHANGES']);
/** Operators whose value is another field name. */
const FIELD_COMPARE = new Set<Operator>([
  'SAMEAS',
  'NSAMEAS',
  'GT_FIELD',
  'LT_FIELD',
  'GT_OR_EQUALS_FIELD',
  'LT_OR_EQUALS_FIELD',
]);

/** The only `javascript:` values allowed (SPEC §10.2.4). Exact, case-sensitive matches. */
export const ALLOWED_SCRIPT_VALUES: readonly RegExp[] = [
  /^javascript:gs\.(?:beginningOf|endOf)(?:Today|Yesterday|Tomorrow|ThisWeek|LastWeek|NextWeek|ThisMonth|LastMonth|NextMonth|ThisQuarter|LastQuarter|ThisYear|LastYear)\(\)$/,
  /^javascript:gs\.(?:daysAgo|daysAgoStart|daysAgoEnd|hoursAgo|hoursAgoStart|hoursAgoEnd|minutesAgo|minutesAgoStart|minutesAgoEnd|monthsAgo|monthsAgoStart|monthsAgoEnd|quartersAgo|quartersAgoStart|quartersAgoEnd|yearsAgo)\(-?\d{1,4}\)$/,
  /^javascript:gs\.getUserID\(\)$/,
];

export type QueryToken =
  | {
      readonly kind: 'condition';
      /** How the condition joins the previous one: `^` (and), `^OR`, or `^NQ` (new query). */
      readonly join: 'and' | 'or' | 'nq';
      readonly field: string;
      readonly operator: Operator;
      readonly value: string;
    }
  | { readonly kind: 'orderby'; readonly field: string; readonly descending: boolean }
  | { readonly kind: 'groupby'; readonly field: string }
  | { readonly kind: 'eq' };

export interface ValidatedQuery {
  /** The query, unchanged. */
  readonly query: string;
  readonly tokens: readonly QueryToken[];
}

/** Unicode control characters plus the line/paragraph separators. */
const FORBIDDEN_CHARS = /[\p{Cc}\p{Zl}\p{Zp}]/u;
const FIELD_PREFIX = /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)*/;

// ---------------------------------------------------------------------------
// javascript: detection

const PERCENT_ESCAPE = /%([0-9a-fA-F]{2})/g;
const INVISIBLE = /[\s\p{Cc}\p{Cf}]/gu;

/** Decodes `%XX` escapes (never throws on malformed input). */
function percentDecode(s: string): string {
  return s.replace(PERCENT_ESCAPE, (_m, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
}

/**
 * Normalises text for the `javascript:` check: percent-decodes until stable (so double encoding
 * doesn't hide anything), applies NFKC (full-width letters and colons), removes whitespace,
 * control and format characters (zero-width spaces etc.), and lower-cases.
 */
export function normaliseForScriptCheck(input: string): string {
  let s = input;
  for (let i = 0; i < 8; i++) {
    const decoded = percentDecode(s);
    if (decoded === s) break;
    s = decoded;
  }
  return s.normalize('NFKC').replace(INVISIBLE, '').toLowerCase();
}

function countScriptMarkers(input: string): number {
  return normaliseForScriptCheck(input).split('javascript:').length - 1;
}

/** True when `value` contains `javascript:` in any disguise. */
export function containsScript(value: string): boolean {
  return countScriptMarkers(value) > 0;
}

export function isAllowedScriptValue(value: string): boolean {
  return ALLOWED_SCRIPT_VALUES.some((re) => re.test(value));
}

// ---------------------------------------------------------------------------
// Validation

export function validateEncodedQuery(query: unknown, argument = 'query'): ValidatedQuery {
  if (typeof query !== 'string') throw new ValidationError(argument, 'must be a string');
  if (query.length > MAX_QUERY_CHARS) {
    throw new ValidationError(argument, `must be at most ${MAX_QUERY_CHARS} characters`);
  }
  if (FORBIDDEN_CHARS.test(query)) {
    throw new ValidationError(argument, 'must not contain control characters or line breaks');
  }
  if (query === '') return { query, tokens: [] };

  const segments = query.split('^');
  const tokens: QueryToken[] = [];
  let allowedScripts = 0;

  segments.forEach((segment, index) => {
    const fail = (message: string): never => {
      throw new ValidationError(argument, `segment ${index + 1} ${quote(segment)}: ${message}`);
    };
    const field = (name: string): string => {
      try {
        return fieldName(name, argument, { dotWalk: true });
      } catch (err) {
        return fail((err as ValidationError).message.slice(argument.length + 2));
      }
    };

    if (segment === '') fail('is empty (a stray ^)');
    if (segment === 'EQ') {
      if (index !== segments.length - 1) fail('EQ must be the last segment');
      tokens.push({ kind: 'eq' });
      return;
    }
    if (segment.startsWith('ORDERBYDESC')) {
      tokens.push({ kind: 'orderby', field: field(segment.slice(11)), descending: true });
      return;
    }
    if (segment.startsWith('ORDERBY')) {
      tokens.push({ kind: 'orderby', field: field(segment.slice(7)), descending: false });
      return;
    }
    if (segment.startsWith('GROUPBY')) {
      tokens.push({ kind: 'groupby', field: field(segment.slice(7)) });
      return;
    }

    let join: 'and' | 'or' | 'nq' = 'and';
    let body = segment;
    if (segment.startsWith('OR') || segment.startsWith('NQ')) {
      join = segment.startsWith('OR') ? 'or' : 'nq';
      body = segment.slice(2);
      if (index === 0) fail(`^${segment.slice(0, 2)} cannot start a query`);
      if (join === 'or' && tokens[tokens.length - 1]?.kind !== 'condition') {
        fail('^OR must follow a condition');
      }
    }

    const match = FIELD_PREFIX.exec(body);
    if (match === null) fail('must start with a field name');
    const fieldText = (match as RegExpExecArray)[0];
    const rest = body.slice(fieldText.length);
    const operator = OPERATORS_LONGEST_FIRST.find((op) => rest.startsWith(op));
    if (operator === undefined) fail('has no allowed operator after the field name');
    const op = operator as Operator;
    const value = rest.slice(op.length);
    const f = field(fieldText);

    if (UNARY.has(op) && value !== '') fail(`${op} takes no value`);
    if (FIELD_COMPARE.has(op)) field(value);
    if (op === 'DYNAMIC') {
      try {
        sysId(value, argument);
      } catch {
        fail('DYNAMIC needs the sys_id of a dynamic filter option');
      }
    }
    for (const part of value.split('@')) {
      if (!containsScript(part)) continue;
      if (!isAllowedScriptValue(part)) {
        fail('javascript: is not allowed except the documented gs date and user helpers');
      }
      allowedScripts++;
    }

    tokens.push({ kind: 'condition', join, field: f, operator: op, value });
  });

  // Defence in depth: every javascript: anywhere in the query must be one we allowed. The
  // per-value check above already covers every position the tokeniser accepts, so this is
  // unreachable today; it guards against future tokeniser changes.
  /* v8 ignore start */
  if (countScriptMarkers(query) !== allowedScripts) {
    throw new ValidationError(
      argument,
      'javascript: is not allowed except the documented gs date and user helpers',
    );
  }
  /* v8 ignore stop */
  return { query, tokens };
}

// ---------------------------------------------------------------------------
// Building queries from free text (SPEC §10.2.3)

/**
 * Validates free text for use as a query value. There is no escape for `^` in encoded
 * queries, so a caret is rejected rather than silently changing the query's meaning.
 */
export function freeTextQueryValue(value: unknown, argument = 'text'): string {
  const v = freeText(value, argument);
  if (FORBIDDEN_CHARS.test(v))
    throw new ValidationError(argument, 'must not contain line breaks or tabs');
  if (v.includes('^')) {
    throw new ValidationError(argument, 'must not contain ^ (it would split the encoded query)');
  }
  if (containsScript(v)) throw new ValidationError(argument, 'must not contain javascript:');
  return v;
}

/** Builds one condition from a validated field, an operator and free-text input. */
export function condition(
  field: string,
  operator: Operator,
  value: string,
  argument = 'text',
): string {
  const v = UNARY.has(operator) ? '' : freeTextQueryValue(value, argument);
  const built = `${field}${operator}${v}`;
  validateEncodedQuery(built, argument);
  return built;
}

/** Joins validated conditions or queries with `^` (AND), skipping empty parts. */
export function joinAnd(...parts: readonly string[]): string {
  return parts.filter((p) => p !== '').join('^');
}
