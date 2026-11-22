/**
 * Field maps for writes (SPEC §10.3) and the field-level write rules (SPEC §6.4).
 */
import { ValidationError } from './errors.js';
import { fieldName } from './identifiers.js';

export const MAX_FIELD_KEYS = 100;
export const MAX_TEXT_VALUE_CHARS = 10_000;
export const MAX_SCRIPT_VALUE_CHARS = 100_000;

export type FieldValue = string | number | boolean | null;
export type FieldMap = Record<string, FieldValue>;

export interface FieldMapOptions {
  /** Fields that hold script (allowed up to 100,000 characters instead of 10,000). */
  readonly scriptFields?: ReadonlySet<string>;
  /** At most this many keys. Default 100. */
  readonly maxKeys?: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

/**
 * Validates a `fields` object: plain object, ≤ 100 keys, keys are plain field names
 * (no dot-walk), values are string/number/boolean/null with size caps.
 * Returns a fresh copy.
 */
export function validateFieldMap(
  value: unknown,
  argument = 'fields',
  options: FieldMapOptions = {},
): FieldMap {
  if (!isPlainObject(value))
    throw new ValidationError(argument, 'must be an object of field names to values');
  const maxKeys = options.maxKeys ?? MAX_FIELD_KEYS;
  const entries = Object.entries(value);
  if (entries.length === 0) throw new ValidationError(argument, 'must set at least one field');
  if (entries.length > maxKeys)
    throw new ValidationError(argument, `may set at most ${maxKeys} fields`);

  const out: FieldMap = {};
  for (const [key, v] of entries) {
    const arg = `${argument}.${key}`;
    fieldName(key, arg);
    if (typeof v === 'string') {
      const max =
        options.scriptFields?.has(key) === true ? MAX_SCRIPT_VALUE_CHARS : MAX_TEXT_VALUE_CHARS;
      if (v.length > max) throw new ValidationError(arg, `must be at most ${max} characters`);
    } else if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw new ValidationError(arg, 'must be a finite number');
    } else if (v !== null && typeof v !== 'boolean') {
      throw new ValidationError(arg, 'must be a string, number, boolean or null');
    }
    out[key] = v as FieldValue;
  }
  return out;
}

export interface WritableFieldOptions {
  /** Allow `sys_scope` and `sys_package` (elevated developer-artifact tools only). */
  readonly allowScopeFields?: boolean;
  /** Dictionary fields of type password/password2 on the target table: never written. */
  readonly passwordFields?: Iterable<string>;
}

/**
 * Applies SPEC §6.4: system fields (`sys_*`) are never written, except `sys_scope` /
 * `sys_package` where allowed. `sys_class_name` is always refused (class changes go
 * through IRE `className`). Password fields are never written. Throws `FIELD_FORBIDDEN`.
 */
export function assertWritableFields(
  fields: FieldMap,
  argument = 'fields',
  options: WritableFieldOptions = {},
): void {
  const passwords = new Set(options.passwordFields ?? []);
  for (const key of Object.keys(fields)) {
    const arg = `${argument}.${key}`;
    if (passwords.has(key)) {
      throw new ValidationError(arg, 'password fields are never written', 'FIELD_FORBIDDEN');
    }
    if (!key.startsWith('sys_')) continue;
    if (options.allowScopeFields === true && (key === 'sys_scope' || key === 'sys_package'))
      continue;
    throw new ValidationError(arg, 'system fields cannot be written', 'FIELD_FORBIDDEN');
  }
}
