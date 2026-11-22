/**
 * Update sets for the API identity, and the update-set discipline for metadata writes
 * (SPEC §8.10, §8.13). Used by the update-set tools (M16), the generic table writes (M11) and,
 * later, the developer-artifact (M17) and ATF (M20) write tools.
 *
 * Confirmed on the PDI (read-only, 2026-11-22; PLAN.md Platform facts):
 * - A user's current update set is the `sys_user_preference` row `name=sys_update_set`, whose
 *   `value` is the `sys_update_set` sys_id. Beside it the platform keeps one row per application
 *   scope, `name=updateSetForScope<sys_scope sys_id>` (`updateSetForScopeglobal` for global),
 *   with the same kind of value. A user with neither row works in the Default set.
 * - `sys_update_xml.name` is `<table>_<record sys_id>` for record updates, and the row's
 *   `update_set` references the set that captured the change (deletes too, `action=DELETE`).
 *
 * Flow for a metadata write: `planUpdateSet` before the confirmation gate (reads only, may
 * refuse with `DEFAULT_UPDATE_SET`), `applyUpdateSetPlan` after it (makes `updateSetId` current
 * when asked), the write, then `verifyLanding` (reads `sys_update_xml`; `UPDATE_SET_MISMATCH`
 * when the change went elsewhere: the write stands).
 */
import { readCurrentUser } from './identity.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { listRecords } from './paging.js';
import { servicesFor } from './services.js';
import type { SnRecord } from './shape.js';
import { tableRecordUrl, tableUrl } from './urls.js';
import { SYS_ID, sysId as checkSysId } from '../validation/identifiers.js';

export const CURRENT_SET_PREFERENCE = 'sys_update_set';
export const SCOPE_SET_PREFERENCE_PREFIX = 'updateSetForScope';
const METADATA_ROOT = 'sys_metadata';
const SCOPE_ID = /^(global|[0-9a-f]{32})$/;
const SET_FIELDS = 'sys_id,name,state,is_default,application,application.name,application.scope';

/** What every metadata-write result carries (SPEC §8.13 item 4). */
export interface UpdateSetRef {
  /** `null` when there is no current update set (only when the check is off). */
  readonly sysId: string | null;
  readonly name: string | null;
}

export interface UpdateSetInfo {
  readonly sysId: string;
  readonly name: string;
  readonly state: string;
  readonly isDefault: boolean;
  readonly application: { readonly sysId: string; readonly name: string; readonly scope: string };
}

export function refOf(set: UpdateSetInfo | null): UpdateSetRef {
  return set === null ? { sysId: null, name: null } : { sysId: set.sysId, name: set.name };
}

const text = (record: SnRecord, key: string): string => {
  const v = record[key];
  return typeof v === 'string' ? v : '';
};

function infoOf(record: SnRecord): UpdateSetInfo {
  return {
    sysId: text(record, 'sys_id'),
    name: text(record, 'name'),
    state: text(record, 'state'),
    isDefault: text(record, 'is_default') === 'true',
    application: {
      sysId: text(record, 'application'),
      name: text(record, 'application.name'),
      scope: text(record, 'application.scope'),
    },
  };
}

export function defaultSetError(reason: string): SnError {
  return new SnError(
    'DEFAULT_UPDATE_SET',
    `This change would land in the Default update set: ${reason}`,
    {
      hint: 'Create or choose an update set and make it current (update_set_create / update_set_set_current, or the ServiceNow UI), then retry.',
    },
  );
}

/** One update set by sys_id (raw values). `NOT_FOUND` when it doesn't exist. */
export async function readUpdateSet(client: SnClient, id: string): Promise<UpdateSetInfo> {
  const res = await client.get<{ result?: unknown }>(
    tableRecordUrl(client.origin, 'sys_update_set', checkSysId(id, 'id'), {
      sysparm_fields: SET_FIELDS,
      sysparm_exclude_reference_link: true,
    }),
    { kind: 'record' },
  );
  const result = res.body?.result;
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    throw new SnError('NOT_FOUND', `No update set with sys_id ${id}`);
  }
  return infoOf(result as SnRecord);
}

export interface CurrentUpdateSet {
  /** The current set, or `null` when none is chosen, it can't be told apart, or it is gone. */
  readonly current: UpdateSetInfo | null;
  /** Why `current` is `null`. */
  readonly reason?: 'none_chosen' | 'ambiguous' | 'missing';
  /** The per-scope choices (`updateSetForScope<scope>`): scope sys_id → update set sys_id. */
  readonly byScope: ReadonlyArray<{ readonly scopeSysId: string; readonly updateSetId: string }>;
}

/** The API identity's current update set, from its own preference rows. */
export async function readCurrentUpdateSet(client: SnClient): Promise<CurrentUpdateSet> {
  const { records } = await listRecords(client, 'sys_user_preference', {
    query: `user=javascript:gs.getUserID()^name=${CURRENT_SET_PREFERENCE}^ORnameSTARTSWITH${SCOPE_SET_PREFERENCE_PREFIX}`,
    fields: ['name', 'value'],
    limit: 100,
  });
  const values = new Set<string>();
  const byScope: Array<{ scopeSysId: string; updateSetId: string }> = [];
  for (const r of records) {
    const name = text(r, 'name');
    const value = text(r, 'value');
    if (name === CURRENT_SET_PREFERENCE) {
      values.add(value);
    } else if (name.startsWith(SCOPE_SET_PREFERENCE_PREFIX)) {
      const scope = name.slice(SCOPE_SET_PREFERENCE_PREFIX.length);
      if (SCOPE_ID.test(scope) && SYS_ID.test(value)) {
        byScope.push({ scopeSysId: scope, updateSetId: value });
      }
    }
  }
  if (values.size === 0) return { current: null, reason: 'none_chosen', byScope };
  const [value] = [...values];
  if (values.size > 1 || value === undefined || !SYS_ID.test(value)) {
    return { current: null, reason: 'ambiguous', byScope };
  }
  try {
    return { current: await readUpdateSet(client, value), byScope };
  } catch (err) {
    if (err instanceof SnError && err.code === 'NOT_FOUND') {
      return { current: null, reason: 'missing', byScope };
    }
    throw err;
  }
}

const REASON_TEXT: Record<NonNullable<CurrentUpdateSet['reason']>, string> = {
  none_chosen: 'no current update set is chosen for this user',
  ambiguous: 'the current update set could not be determined',
  missing: 'the current update set no longer exists',
};

/**
 * Makes `set` current for the API identity: upserts its `sys_update_set` preference and the
 * per-scope preference for the set's application. Returns the preference names changed.
 */
export async function setCurrentUpdateSet(
  client: SnClient,
  set: UpdateSetInfo,
): Promise<{ readonly preferences: readonly string[] }> {
  const user = await readCurrentUser(client);
  const names = [CURRENT_SET_PREFERENCE];
  if (SCOPE_ID.test(set.application.sysId)) {
    names.push(`${SCOPE_SET_PREFERENCE_PREFIX}${set.application.sysId}`);
  }
  const { records } = await listRecords(client, 'sys_user_preference', {
    query: `user=${user.sysId}^name=${names.join('^ORname=')}`,
    fields: ['sys_id', 'name', 'value'],
    limit: 20,
  });
  const changed: string[] = [];
  for (const name of names) {
    const rows = records.filter((r) => text(r, 'name') === name);
    if (rows.length === 0) {
      await client.request(
        'POST',
        tableUrl(client.origin, 'sys_user_preference', { sysparm_fields: 'sys_id' }),
        { body: { json: { user: user.sysId, name, value: set.sysId, type: 'string' } } },
      );
      changed.push(name);
      continue;
    }
    for (const row of rows) {
      if (text(row, 'value') === set.sysId) continue;
      await client.request(
        'PATCH',
        tableRecordUrl(
          client.origin,
          'sys_user_preference',
          checkSysId(row['sys_id'], 'sys_user_preference.sys_id'),
          { sysparm_fields: 'sys_id' },
        ),
        { kind: 'record', body: { json: { value: set.sysId } } },
      );
      if (!changed.includes(name)) changed.push(name);
    }
  }
  return { preferences: changed };
}

/**
 * True when `table` extends `sys_metadata` (or is it). A missing table is `NOT_FOUND`; a
 * hierarchy that can't be read counts as metadata (fail closed).
 */
export async function isMetadataTable(client: SnClient, table: string): Promise<boolean> {
  try {
    return (await servicesFor(client).classifier.hierarchy(table)).includes(METADATA_ROOT);
  } catch (err) {
    if (err instanceof SnError && err.code === 'NOT_FOUND') throw err;
    return true;
  }
}

/** What a metadata write will do about update sets, decided before the confirmation gate. */
export interface UpdateSetPlan {
  /** The set the change should land in (`null`: none known, only with the check off). */
  readonly expected: UpdateSetInfo | null;
  /** The set that is current now (`null` when none is chosen). */
  readonly before: UpdateSetInfo | null;
  /** `updateSetId` was given and isn't current yet: `applyUpdateSetPlan` switches to it. */
  readonly switchTo: UpdateSetInfo | null;
}

export interface PlanOptions {
  /** The instance's `updateSet.requireNonDefault`. */
  readonly requireNonDefault: boolean;
  /** The tool's `updateSetId?` (SPEC §8.13 item 2). */
  readonly updateSetId?: string | undefined;
}

/** Reads the current (and the requested) update set; refuses the Default set (SPEC §8.13 item 1). */
export async function planUpdateSet(
  client: SnClient,
  options: PlanOptions,
): Promise<UpdateSetPlan> {
  const now = await readCurrentUpdateSet(client);
  if (options.updateSetId !== undefined) {
    const wanted = await readUpdateSet(client, checkSysId(options.updateSetId, 'updateSetId'));
    if (wanted.state !== 'in progress') {
      throw new SnError(
        'VALIDATION_ERROR',
        `updateSetId: the update set is "${wanted.state}", not "in progress"`,
        { data: { argument: 'updateSetId' } },
      );
    }
    if (wanted.isDefault && options.requireNonDefault) {
      throw defaultSetError(
        `the update set given in updateSetId (${wanted.name}) is a Default set`,
      );
    }
    const isCurrent = now.current?.sysId === wanted.sysId;
    return { expected: wanted, before: now.current, switchTo: isCurrent ? null : wanted };
  }
  if (now.current === null) {
    if (options.requireNonDefault) throw defaultSetError(REASON_TEXT[now.reason ?? 'none_chosen']);
    return { expected: null, before: null, switchTo: null };
  }
  if (now.current.isDefault && options.requireNonDefault) {
    throw defaultSetError(`the current update set (${now.current.name}) is a Default set`);
  }
  // Completing a set leaves the preference pointing at it (seen on the PDI): the platform can't
  // record into a closed set, so where the change would go is unknown.
  if (now.current.state !== 'in progress') {
    if (options.requireNonDefault) {
      throw defaultSetError(
        `the current update set (${now.current.name}) is "${now.current.state}", not "in progress"`,
      );
    }
    return { expected: null, before: now.current, switchTo: null };
  }
  return { expected: now.current, before: now.current, switchTo: null };
}

/** Makes the planned set current, after the gate. Returns what to report (SPEC §8.13 item 2). */
export async function applyUpdateSetPlan(
  client: SnClient,
  plan: UpdateSetPlan,
): Promise<{ readonly madeCurrent: UpdateSetRef; readonly previous: UpdateSetRef } | undefined> {
  if (plan.switchTo === null) return undefined;
  await setCurrentUpdateSet(client, plan.switchTo);
  return { madeCurrent: refOf(plan.switchTo), previous: refOf(plan.before) };
}

/** Where the change was recorded, as read back from `sys_update_xml`. */
export interface Landing {
  readonly updateSet: UpdateSetRef;
  /**
   * `landed`: recorded in the expected set (or, with no expected set, wherever it is).
   * `not_recorded`: no `sys_update_xml` row was found (the table may not be tracked).
   * `unverified`: `sys_update_xml` could not be read (the write still happened).
   */
  readonly updateSetCheck: 'landed' | 'not_recorded' | 'unverified';
  readonly action?: string;
}

async function findUpdateXml(client: SnClient, recordId: string): Promise<SnRecord | undefined> {
  const { records } = await listRecords(client, 'sys_update_xml', {
    query: `nameENDSWITH_${recordId}^ORDERBYDESCsys_recorded_at`,
    fields: ['name', 'action', 'update_set', 'update_set.name'],
    limit: 1,
  });
  return records[0];
}

/**
 * Checks where the write to `table`/`recordId` was recorded (SPEC §8.13 item 3). Throws
 * `UPDATE_SET_MISMATCH` (data: where it went and where it should have gone) when it landed in
 * a different set than `plan.expected`. A failed read is reported as `unverified`, never thrown,
 * because the write has already happened.
 */
export async function verifyLanding(
  client: SnClient,
  table: string,
  recordId: string,
  plan: UpdateSetPlan,
): Promise<Landing> {
  let row: SnRecord | undefined;
  try {
    row = await findUpdateXml(client, checkSysId(recordId, 'sysId'));
  } catch (err) {
    if (!(err instanceof SnError) || err.code === 'AUTH_FAILED' || err.code === 'AUTH_REQUIRED') {
      throw err;
    }
    return { updateSet: refOf(plan.expected), updateSetCheck: 'unverified' };
  }
  if (row === undefined) {
    return { updateSet: refOf(plan.expected), updateSetCheck: 'not_recorded' };
  }
  const actual: UpdateSetRef = {
    sysId: SYS_ID.test(text(row, 'update_set')) ? text(row, 'update_set') : null,
    name: text(row, 'update_set.name') || null,
  };
  const action = text(row, 'action');
  if (plan.expected !== null && actual.sysId !== plan.expected.sysId) {
    throw new SnError(
      'UPDATE_SET_MISMATCH',
      `The change to ${table} ${recordId} was written, but it was recorded in update set ${
        actual.name ?? actual.sysId ?? '(unknown)'
      } instead of ${plan.expected.name}`,
      {
        hint: 'The write stands. Move the change with the ServiceNow UI, or check the record application scope against the update set application.',
        data: {
          written: true,
          table,
          sysId: recordId,
          updateSet: actual,
          expectedUpdateSet: refOf(plan.expected),
        },
      },
    );
  }
  return { updateSet: actual, updateSetCheck: 'landed', ...(action === '' ? {} : { action }) };
}
