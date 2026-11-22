/**
 * Identifier validators (SPEC §10.1). Each returns the input unchanged when valid
 * and throws `ValidationError` (naming the argument) otherwise.
 */
import { ValidationError } from './errors.js';

export const TABLE_NAME = /^[a-z][a-z0-9_]{0,79}$/;
export const FIELD_NAME = /^[a-z_][a-z0-9_]{0,79}$/;
export const SYS_ID = /^[0-9a-f]{32}$/;
export const RECORD_NUMBER = /^[A-Z]{2,8}[0-9]{4,12}$/;
export const INSTANCE_ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;

/** Maximum segments in a dot-walk path (`a.b.c.d`). */
export const MAX_DOT_WALK_SEGMENTS = 4;
export const MAX_USER_NAME_CHARS = 100;
export const MAX_FREE_TEXT_CHARS = 1000;

/** Field names that would be dangerous as JavaScript object keys. */
const RESERVED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

/** Any Unicode control character (C0, DEL, C1). */
const CONTROL = /\p{Cc}/u;
/** Control characters other than `\n` and `\t`. */
const CONTROL_EXCEPT_NL_TAB = /[^\P{Cc}\n\t]/u;

function check(ok: boolean, argument: string, message: string): void {
  if (!ok) throw new ValidationError(argument, message);
}

function requireString(value: unknown, argument: string): string {
  check(typeof value === 'string', argument, 'must be a string');
  return value as string;
}

export function tableName(value: unknown, argument = 'table'): string {
  const v = requireString(value, argument);
  check(TABLE_NAME.test(v), argument, 'must be a table name matching ^[a-z][a-z0-9_]{0,79}$');
  return v;
}

export interface FieldNameOptions {
  /** Allow dot-walked paths such as `caller_id.manager.name`. Default false. */
  readonly dotWalk?: boolean;
}

export function fieldName(
  value: unknown,
  argument = 'field',
  options: FieldNameOptions = {},
): string {
  const v = requireString(value, argument);
  const segments = v.split('.');
  if (segments.length > 1) {
    check(options.dotWalk === true, argument, 'dot-walked field paths are not allowed here');
    check(
      segments.length <= MAX_DOT_WALK_SEGMENTS,
      argument,
      `dot-walked paths may have at most ${MAX_DOT_WALK_SEGMENTS} segments`,
    );
  }
  for (const segment of segments) {
    check(
      FIELD_NAME.test(segment),
      argument,
      'must be a field name matching ^[a-z_][a-z0-9_]{0,79}$',
    );
    check(!RESERVED_KEYS.has(segment), argument, 'is a reserved name');
  }
  return v;
}

/** Validates a list of (optionally dot-walked) field names, e.g. for `sysparm_fields`. */
export function fieldList(value: unknown, argument = 'fields', maxFields = 100): string[] {
  check(Array.isArray(value), argument, 'must be an array of field names');
  const list = value as unknown[];
  check(list.length <= maxFields, argument, `may list at most ${maxFields} fields`);
  const out = list.map((f, i) => fieldName(f, `${argument}[${i}]`, { dotWalk: true }));
  return [...new Set(out)];
}

export function sysId(value: unknown, argument = 'sys_id'): string {
  const v = requireString(value, argument);
  check(SYS_ID.test(v), argument, 'must be a sys_id (32 lowercase hex characters)');
  return v;
}

export function recordNumber(value: unknown, argument = 'number'): string {
  const v = requireString(value, argument);
  check(RECORD_NUMBER.test(v), argument, 'must be a record number such as INC0010001');
  return v;
}

export function instanceAlias(value: unknown, argument = 'instance'): string {
  const v = requireString(value, argument);
  check(
    INSTANCE_ALIAS.test(v),
    argument,
    'must be an instance alias matching ^[a-z][a-z0-9_-]{0,31}$',
  );
  return v;
}

export function userName(value: unknown, argument = 'user_name'): string {
  const v = requireString(value, argument);
  check(
    v.length >= 1 && v.length <= MAX_USER_NAME_CHARS,
    argument,
    `must be 1–${MAX_USER_NAME_CHARS} characters`,
  );
  check(!CONTROL.test(v), argument, 'must not contain control characters');
  return v;
}

/** Free text (search terms, notes): ≤ 1000 chars, no control characters except `\n` and `\t`. */
export function freeText(
  value: unknown,
  argument = 'text',
  maxChars = MAX_FREE_TEXT_CHARS,
): string {
  const v = requireString(value, argument);
  check(v.length <= maxChars, argument, `must be at most ${maxChars} characters`);
  check(
    !CONTROL_EXCEPT_NL_TAB.test(v),
    argument,
    'must not contain control characters other than newline and tab',
  );
  return v;
}
