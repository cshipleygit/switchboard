/**
 * Reference inputs (SPEC §7.5): a sys_id passes through; anything else is looked up by
 * exact match on the referenced table's display fields.
 */
import { freeTextQueryValue } from '../validation/encoded-query.js';
import { SYS_ID, fieldName, tableName } from '../validation/identifiers.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { listRecords } from './paging.js';

export interface ReferenceTarget {
  /** The referenced table, e.g. `sys_user`. */
  readonly table: string;
  /** Fields compared for an exact match, in order, e.g. `['user_name', 'email', 'name']`. */
  readonly matchFields: readonly string[];
  /** The field shown for candidates. Defaults to the first match field. */
  readonly displayField?: string;
}

export interface ResolvedReference {
  readonly sysId: string;
  /** Present when the value was looked up. */
  readonly display?: string;
}

const MAX_CANDIDATES = 5;

/**
 * Resolves `input` for `argument`. 0 matches → `REFERENCE_NOT_FOUND`;
 * more than one → `REFERENCE_AMBIGUOUS` with up to 5 candidates.
 */
export async function resolveReference(
  client: SnClient,
  target: ReferenceTarget,
  input: string,
  argument: string,
): Promise<ResolvedReference> {
  if (SYS_ID.test(input)) return { sysId: input };

  const table = tableName(target.table);
  const fields = target.matchFields.map((f) => fieldName(f));
  if (fields.length === 0) throw new Error('matchFields must not be empty');
  const display = fieldName(target.displayField ?? (fields[0] as string));
  const value = freeTextQueryValue(input.trim(), argument);
  if (value === '') throw new SnError('VALIDATION_ERROR', `${argument}: must not be empty`);

  const query = fields.map((f, i) => `${i === 0 ? '' : 'OR'}${f}=${value}`).join('^');
  const { records } = await listRecords(client, table, {
    query,
    fields: [...new Set(['sys_id', display])],
    limit: MAX_CANDIDATES + 1,
  });

  const candidates = records
    .map((r) => ({ sysId: String(r['sys_id'] ?? ''), display: String(r[display] ?? '') }))
    .filter((c) => SYS_ID.test(c.sysId));
  if (candidates.length === 0) {
    throw new SnError('REFERENCE_NOT_FOUND', `${argument}: no ${table} record matches`, {
      hint: `Matched exactly on ${fields.join(', ')}. Pass a sys_id to be explicit.`,
    });
  }
  if (candidates.length > 1) {
    throw new SnError('REFERENCE_AMBIGUOUS', `${argument}: more than one ${table} record matches`, {
      hint: 'Pass the sys_id of the one you mean.',
      data: { candidates: candidates.slice(0, MAX_CANDIDATES) },
    });
  }
  return candidates[0] as ResolvedReference;
}
