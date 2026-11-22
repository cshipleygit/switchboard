/** Pieces shared by the catalog, request and approval tools (SPEC §8.6). */
import * as z from 'zod/v4';
import { truncateText } from '../../sn/shape.js';

export const sysIdArg = (what: string) => z.string().min(1).max(40).describe(what);

/** A value from a Service Catalog API object, flattened to something short and plain. */
export function plain(value: unknown, maxChars: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value === '' ? undefined : truncateText(value, maxChars);
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return undefined;
  if (typeof value === 'object') {
    const o = value as Record<string, unknown>;
    const label = o['title'] ?? o['label'] ?? o['name'] ?? o['display_value'];
    const id = o['sys_id'] ?? o['value'];
    if (typeof label === 'string' && typeof id === 'string' && label !== id) {
      return { sysId: id, name: truncateText(label, maxChars) };
    }
    if (typeof label === 'string') return truncateText(label, maxChars);
    if (typeof id === 'string') return id;
  }
  return undefined;
}

/** Copies `keys` of `source` into a plain object, skipping empty values. */
export function pick(
  source: Record<string, unknown>,
  keys: Readonly<Record<string, string>>,
  maxChars: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [from, to] of Object.entries(keys)) {
    const v = plain(source[from], maxChars);
    if (v !== undefined) out[to] = v;
  }
  return out;
}

export function asObject(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** The raw value of a shaped field: a scalar, or the `value` of a `{value, display}` pair. */
export function rawOf(value: unknown): string {
  const o = asObject(value);
  const raw = o === undefined ? value : o['value'];
  return typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
}

/** The display text of a shaped field. */
export function displayOf(value: unknown): string {
  const o = asObject(value);
  const raw = o === undefined ? value : (o['display'] ?? o['value']);
  return typeof raw === 'string' ? raw : typeof raw === 'number' ? String(raw) : '';
}
