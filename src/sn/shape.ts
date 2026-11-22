/**
 * Result shaping (SPEC §7.4): display-value compaction, long-field truncation, password
 * redaction and the overall result-size cap.
 */
import { REDACTED } from '../logging/redact.js';
import { SnError } from './errors.js';

export type SnRecord = Record<string, unknown>;

export interface ShapeOptions {
  /** Strings longer than this are cut (SPEC default 4000). */
  readonly maxFieldChars: number;
  /** Fields exempt from truncation (`fullFields`). */
  readonly fullFields?: ReadonlySet<string>;
  /** Fields whose values are always replaced (password/password2 dictionary fields). */
  readonly redactFields?: ReadonlySet<string>;
}

export function truncateText(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}…[truncated ${value.length - maxChars} chars]`;
}

function isValuePair(v: unknown): v is { value: unknown; display_value: unknown } {
  return (
    v !== null && typeof v === 'object' && !Array.isArray(v) && 'value' in v && 'display_value' in v
  );
}

function cut(v: unknown, max: number | undefined): unknown {
  return typeof v === 'string' && max !== undefined ? truncateText(v, max) : v;
}

/**
 * Shapes one record returned with `sysparm_display_value=all` (or raw/display):
 * `{value, display_value}` pairs become a scalar when both are equal, else `{value, display}`.
 */
export function shapeRecord(record: SnRecord, options: ShapeOptions): SnRecord {
  const out: SnRecord = {};
  for (const [field, raw] of Object.entries(record)) {
    if (options.redactFields?.has(field) === true) {
      out[field] = REDACTED;
      continue;
    }
    const max = options.fullFields?.has(field) === true ? undefined : options.maxFieldChars;
    if (isValuePair(raw)) {
      const value = cut(raw.value, max);
      const display = cut(raw.display_value, max);
      out[field] = raw.value === raw.display_value ? value : { value, display };
    } else {
      out[field] = cut(raw, max);
    }
  }
  return out;
}

export interface FittedRecords {
  readonly records: SnRecord[];
  /** True when records were dropped from the end to fit `maxBytes`. */
  readonly truncated: boolean;
}

/**
 * Drops records from the end until `{...envelope, records}` serialises to at most `maxBytes`.
 * Throws `RESULT_TOO_LARGE` if not even one record fits.
 */
export function fitToSize(
  records: readonly SnRecord[],
  envelope: SnRecord,
  maxBytes: number,
): FittedRecords {
  const baseBytes = Buffer.byteLength(JSON.stringify({ ...envelope, records: [] }), 'utf8');
  let total = baseBytes;
  let kept = 0;
  for (const r of records) {
    const size = Buffer.byteLength(JSON.stringify(r), 'utf8') + (kept > 0 ? 1 : 0);
    if (total + size > maxBytes) break;
    total += size;
    kept++;
  }
  if (kept === 0 && records.length > 0) {
    throw new SnError(
      'RESULT_TOO_LARGE',
      'Even a single record is larger than the result size limit',
      {
        hint: 'Ask for fewer fields (fields), or leave long fields truncated.',
      },
    );
  }
  return { records: records.slice(0, kept), truncated: kept < records.length };
}
