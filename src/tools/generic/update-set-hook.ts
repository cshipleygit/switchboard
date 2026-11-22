/**
 * Update-set discipline for generic writes to `sys_metadata` tables (SPEC §8.13), as a stub
 * until M16 builds the shared helper (`src/sn/update-set-guard.ts`).
 *
 * What the stub does: reads the API identity's current update set from its
 * `sys_user_preference` row (`name=sys_update_set`) and refuses with `DEFAULT_UPDATE_SET` when
 * that is the Default set, when there is no preference (the platform then uses a Default set),
 * or when it can't be told apart (fail closed). It does not take `updateSetId?` and does not
 * check `sys_update_xml` after the write; both arrive with M16.
 */
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import { tableRecordUrl } from '../../sn/urls.js';
import { SYS_ID } from '../../validation/identifiers.js';

export interface UpdateSetRef {
  /** `null` when there is no current-update-set preference (only when the check is off). */
  readonly sysId: string | null;
  readonly name: string | null;
}

const PREFERENCE_QUERY = 'user=javascript:gs.getUserID()^name=sys_update_set';
const METADATA_ROOT = 'sys_metadata';

function defaultSetError(reason: string): SnError {
  return new SnError(
    'DEFAULT_UPDATE_SET',
    `This change would land in the Default update set: ${reason}`,
    {
      hint: 'Create or choose an update set and make it current (update_set_create / update_set_set_current, or the ServiceNow UI), then retry.',
    },
  );
}

function str(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  return typeof v === 'string' ? v : undefined;
}

/**
 * True when `table` extends `sys_metadata` (or is it). A missing table is `NOT_FOUND`; a
 * hierarchy that can't be read counts as metadata (fail closed).
 */
export async function isMetadataTable(ctx: ToolContext, table: string): Promise<boolean> {
  const classifier = servicesFor(await ctx.instance.client()).classifier;
  try {
    return (await classifier.hierarchy(table)).includes(METADATA_ROOT);
  } catch (err) {
    if (err instanceof SnError && err.code === 'NOT_FOUND') throw err;
    return true;
  }
}

/**
 * The current update set, after checking it isn't the Default set (unless
 * the instance's `updateSet.requireNonDefault` is off). Throws `DEFAULT_UPDATE_SET`.
 */
export async function requireNonDefaultUpdateSet(ctx: ToolContext): Promise<UpdateSetRef> {
  const required = ctx.instance.config.updateSet.requireNonDefault;
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, 'sys_user_preference', {
    query: PREFERENCE_QUERY,
    fields: ['value'],
    limit: 2,
  });
  const values = new Set(records.map((r) => str(r, 'value') ?? ''));
  if (values.size === 0) {
    if (required) throw defaultSetError('no current update set is chosen for this user');
    return { sysId: null, name: null };
  }
  const [value] = [...values];
  if (values.size > 1 || value === undefined || !SYS_ID.test(value)) {
    if (required) throw defaultSetError('the current update set could not be determined');
    return { sysId: null, name: null };
  }

  let set: Record<string, unknown>;
  try {
    const res = await client.get<{ result?: unknown }>(
      tableRecordUrl(client.origin, 'sys_update_set', value, {
        sysparm_fields: 'sys_id,name,is_default',
        sysparm_exclude_reference_link: true,
      }),
      { kind: 'record' },
    );
    const result = res.body?.result;
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new SnError('NOT_FOUND', 'no update set');
    }
    set = result as Record<string, unknown>;
  } catch (err) {
    if (!(err instanceof SnError) || err.code !== 'NOT_FOUND') throw err;
    if (required) throw defaultSetError('the current update set no longer exists');
    return { sysId: null, name: null };
  }
  const ref: UpdateSetRef = { sysId: value, name: str(set, 'name') ?? null };
  if (required && str(set, 'is_default') !== 'false') {
    throw defaultSetError(
      `the current update set${ref.name === null ? '' : ` (${ref.name})`} is a Default set`,
    );
  }
  return ref;
}
