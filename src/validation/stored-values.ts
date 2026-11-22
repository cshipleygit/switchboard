/**
 * Stored catalog values that may start with `javascript:` (SPEC §10.2 item 6).
 *
 * §10.2 governs queries switchboard *sends*. A variable's `reference.qualifierScript` and
 * `defaultValue`, accepted only by `catalog_item_build` and `catalog_variable_set_build`
 * (tier `elevated`), are *stored* as metadata and run by the platform. They are treated as
 * script fields (§10.3 size limit), are never placed in a query, never evaluated, and never used
 * to test a qualifier. These validators check only the shape and the size.
 */
import { ValidationError } from './errors.js';
import { normaliseForScriptCheck } from './encoded-query.js';
import { MAX_SCRIPT_VALUE_CHARS, MAX_TEXT_VALUE_CHARS } from './fields.js';

/** Control characters (C0, DEL, C1) other than tab, newline and carriage return. */
const BAD_CONTROL = /[^\P{Cc}\t\n\r]/u;
const SCRIPT_PREFIX = /^\s*javascript:/i;

export interface StoredValue {
  readonly value: string;
  /** True when the value is a `javascript:` expression (stored, never run by switchboard). */
  readonly script: boolean;
}

/** True when a stored value is a `javascript:` expression, in any disguise. */
export function isStoredScript(value: string): boolean {
  return normaliseForScriptCheck(value).startsWith('javascript:');
}

/**
 * An advanced reference qualifier: must start with `javascript:` (plain, so the platform sees the
 * prefix), ≤ 100,000 characters, no control characters other than tab and line breaks.
 */
export function storedQualifierScript(value: unknown, argument: string): StoredValue {
  if (typeof value !== 'string') throw new ValidationError(argument, 'must be a string');
  if (!SCRIPT_PREFIX.test(value)) {
    throw new ValidationError(
      argument,
      'must start with javascript: (use qualifier for a simple encoded query)',
    );
  }
  if (value.length > MAX_SCRIPT_VALUE_CHARS) {
    throw new ValidationError(argument, `must be at most ${MAX_SCRIPT_VALUE_CHARS} characters`);
  }
  if (BAD_CONTROL.test(value)) {
    throw new ValidationError(argument, 'must not contain control characters');
  }
  return { value, script: true };
}

/**
 * A variable default value: a literal (≤ 10,000 characters) or a `javascript:` expression
 * (≤ 100,000). A value that hides the prefix (encoded, spaced or with invisible characters) is
 * refused, so what is stored is exactly what is reviewed.
 */
export function storedDefaultValue(value: unknown, argument: string): StoredValue {
  if (typeof value !== 'string') throw new ValidationError(argument, 'must be a string');
  if (BAD_CONTROL.test(value)) {
    throw new ValidationError(argument, 'must not contain control characters');
  }
  const plain = SCRIPT_PREFIX.test(value);
  if (!plain && isStoredScript(value)) {
    throw new ValidationError(argument, 'a script default must start plainly with javascript:');
  }
  const max = plain ? MAX_SCRIPT_VALUE_CHARS : MAX_TEXT_VALUE_CHARS;
  if (value.length > max) throw new ValidationError(argument, `must be at most ${max} characters`);
  return { value, script: plain };
}
