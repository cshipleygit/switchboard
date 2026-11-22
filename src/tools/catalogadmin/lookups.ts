/**
 * The resolve-and-validate pass's instance lookups (SPEC §8.16 "Validation and dryRun"). Each
 * lookup records a problem instead of throwing for a user mistake (no match, several matches, a
 * bad name), so one run reports every problem. Transport and permission errors still throw.
 */
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import type { SnRecord } from '../../sn/shape.js';
import { freeTextQueryValue, joinAnd } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';

export interface Problem {
  readonly path: string;
  readonly message: string;
}

export class Problems {
  readonly list: Problem[] = [];

  add(path: string, message: string): void {
    this.list.push({ path, message });
  }

  get empty(): boolean {
    return this.list.length === 0;
  }

  /**
   * Runs `fn`; a validation error, an unknown choice or a missing/ambiguous reference becomes a
   * problem at `path` (and `undefined` is returned). Anything else is rethrown.
   */
  async catch<T>(path: string, fn: () => Promise<T> | T): Promise<T | undefined> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof ValidationError) {
        this.add(path, stripArgument(err.message, err.argument));
        return undefined;
      }
      if (
        err instanceof SnError &&
        (err.code === 'VALIDATION_ERROR' ||
          err.code === 'FIELD_FORBIDDEN' ||
          err.code === 'CHOICE_UNKNOWN' ||
          err.code === 'REFERENCE_NOT_FOUND' ||
          err.code === 'REFERENCE_AMBIGUOUS' ||
          err.code === 'NOT_FOUND')
      ) {
        this.add(path, err.hint === undefined ? err.message : `${err.message}. ${err.hint}`);
        return undefined;
      }
      throw err;
    }
  }

  /** `VALIDATION_ERROR` with every problem (SPEC §8.16), when there are any. */
  throwIfAny(): void {
    if (this.empty) return;
    throw new SnError(
      'VALIDATION_ERROR',
      `The definition has ${this.list.length} problem${this.list.length === 1 ? '' : 's'}; nothing was written`,
      { data: { problems: this.list } },
    );
  }
}

function stripArgument(message: string, argument: string): string {
  return message.startsWith(`${argument}: `) ? message.slice(argument.length + 2) : message;
}

export interface Found {
  readonly sysId: string;
  readonly display: string;
}

export interface FindSpec {
  readonly table: string;
  /** Fields compared exactly (OR). */
  readonly matchFields: readonly string[];
  /** Extra AND condition (already validated). */
  readonly extra?: string;
  /** What the record is called in messages. */
  readonly what: string;
}

/**
 * Finds exactly one record by sys_id (checked to exist, within `extra`) or by exact match.
 * Records a problem and returns `undefined` when there is none or more than one.
 */
export async function findOne(
  client: SnClient,
  spec: FindSpec,
  input: string,
  path: string,
  problems: Problems,
): Promise<Found | undefined> {
  const value = input.trim();
  let match: string;
  if (SYS_ID.test(value)) {
    match = `sys_id=${value}`;
  } else {
    const v = await problems.catch(path, () => freeTextQueryValue(value, path));
    if (v === undefined) return undefined;
    if (v === '') {
      problems.add(path, 'must not be empty');
      return undefined;
    }
    match = spec.matchFields.map((f, i) => `${i === 0 ? '' : 'OR'}${f}=${v}`).join('^');
  }
  const display = spec.matchFields[0] as string;
  const { records } = await listRecords(client, spec.table, {
    query: joinAnd(match, spec.extra ?? ''),
    fields: ['sys_id', display],
    limit: 6,
  });
  const ids = records.filter((r) => SYS_ID.test(text(r['sys_id'])));
  if (ids.length === 0) {
    problems.add(path, `no ${spec.what} matches "${value}"`);
    return undefined;
  }
  if (ids.length > 1) {
    problems.add(path, `${ids.length} ${spec.what} records match "${value}"; pass the sys_id`);
    return undefined;
  }
  const r = ids[0] as SnRecord;
  return { sysId: text(r['sys_id']), display: text(r[display]) };
}

export const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** True when the table exists; records a problem otherwise. */
export async function tableExists(
  client: SnClient,
  table: string,
  path: string,
  problems: Problems,
): Promise<readonly string[] | undefined> {
  try {
    return await servicesFor(client).classifier.hierarchy(table);
  } catch (err) {
    if (err instanceof SnError && err.code === 'NOT_FOUND') {
      problems.add(path, `table ${table} does not exist`);
      return undefined;
    }
    throw err;
  }
}

/** The names in `fields` that exist on the table or its parents (sys_dictionary). */
export async function existingFields(
  client: SnClient,
  chain: readonly string[],
  fields: readonly string[],
): Promise<ReadonlySet<string>> {
  const wanted = [...new Set(fields)];
  if (wanted.length === 0) return new Set();
  const { records } = await listRecords(client, 'sys_dictionary', {
    query: `nameIN${chain.join(',')}^elementIN${wanted.join(',')}`,
    fields: ['element'],
    limit: 500,
  });
  return new Set(records.map((r) => text(r['element'])));
}

/** Reads one record by sys_id, or `undefined` when it doesn't exist. */
export async function readById(
  client: SnClient,
  table: string,
  sysId: string,
  fields: readonly string[],
): Promise<SnRecord | undefined> {
  const { records } = await listRecords(client, table, {
    query: `sys_id=${sysId}`,
    fields: [...fields],
    limit: 1,
  });
  return records[0];
}
