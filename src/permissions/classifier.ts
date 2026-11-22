/**
 * Table classification for generic writes (SPEC §6.3).
 *
 * `table_create`, `table_update`, `table_delete`, `attachment_upload` and `attachment_delete`
 * can target any table, so the tier comes from the target table, checked in this order:
 *
 * 1. Denylist: never writable through switchboard, any tier.
 * 2. `sys_variable_value`: `atf` when the row's `document` is `sys_atf_step`, else `elevated`.
 * 3. ATF set (`sys_atf_*`, `atf_input_variable`, `atf_output_variable`): `atf`.
 * 4. Elevated set (names and prefixes): `elevated`.
 * 5. Then by hierarchy (`sys_db_object.super_class`, walked one table at a time):
 *    an extension of a denylisted table is denied; an extension of an elevated table, or any
 *    `sys_metadata` descendant, is `elevated`; the `cmdb` hierarchy is `cmdb_write`;
 *    everything else is `write`.
 *
 * Anything that can't be determined (an error, an ACL hiding the row, a missing table, a
 * cycle, a chain deeper than 20) fails closed to `elevated`.
 */
import type { OptInTier } from '../config/schema.js';
import type { SnClient } from '../sn/client.js';
import { SnError, type ErrorCode } from '../sn/errors.js';
import { listRecords } from '../sn/paging.js';
import { TABLE_NAME, tableName } from '../validation/identifiers.js';

// ---------------------------------------------------------------------------
// Static sets (SPEC §6.3)

const DENY_EXACT: ReadonlySet<string> = new Set([
  'discovery_credentials',
  'oauth_credential',
  'oauth_entity',
  'sys_audit',
  'sys_auth_profile',
  'sys_auth_profile_basic',
  'sys_certificate',
  'sys_db_object',
  'sys_dictionary',
  'sys_glide_object',
  'sys_properties_category',
  'sys_update_xml',
  'sys_user_has_password',
  'sys_user_session',
]);

const ELEVATED_EXACT: ReadonlySet<string> = new Set([
  'sp_angular_provider',
  'sp_widget',
  'sys_app',
  'sys_group_has_role',
  'sys_plugins',
  'sys_processor',
  'sys_properties',
  'sys_remote_update_set',
  'sys_scope',
  'sys_script',
  'sys_script_client',
  'sys_script_fix',
  'sys_script_include',
  'sys_security_acl',
  'sys_security_acl_role',
  'sys_store_app',
  'sys_transform_entry',
  'sys_transform_map',
  'sys_transform_script',
  'sys_trigger',
  'sys_ui_action',
  'sys_ui_macro',
  'sys_ui_page',
  'sys_ui_policy',
  'sys_ui_script',
  'sys_update_set_source',
  'sys_user_has_role',
  'sys_user_role',
  'sys_user_role_contains',
  'sys_web_service',
  'sys_ws_definition',
  'sys_ws_operation',
  'sysauto',
]);

const ELEVATED_PREFIXES: readonly string[] = [
  'sys_flow_',
  'sys_hub_',
  'sys_rest_message',
  'sys_soap_message',
];

const ATF_EXACT: ReadonlySet<string> = new Set(['atf_input_variable', 'atf_output_variable']);
const ATF_PREFIX = 'sys_atf_';

const VARIABLE_VALUE_TABLE = 'sys_variable_value';
const ATF_STEP_TABLE = 'sys_atf_step';
const METADATA_ROOT = 'sys_metadata';
/** A table is `cmdb_write` when it is one of these or extends one (SPEC §6.1, §6.3 item 4). */
const CMDB_TABLES: ReadonlySet<string> = new Set(['cmdb', 'cmdb_rel_ci']);

/** True for a table on the denylist by name (SPEC §6.3 item 1). */
export function isDenylisted(table: string): boolean {
  return DENY_EXACT.has(table) || table.startsWith('syslog') || table.endsWith('_credentials');
}

/** True for a table in the elevated set by name (SPEC §6.3 item 2, without the hierarchy). */
export function isElevatedByName(table: string): boolean {
  return ELEVATED_EXACT.has(table) || ELEVATED_PREFIXES.some((p) => table.startsWith(p));
}

/** True for a table in the ATF set (SPEC §6.3 item 3). */
export function isAtfTable(table: string): boolean {
  return table.startsWith(ATF_PREFIX) || ATF_EXACT.has(table);
}

// ---------------------------------------------------------------------------
// Results

export type ClassificationReason =
  | 'denylist'
  | 'denylist_extension'
  | 'atf_set'
  | 'atf_variable_value'
  | 'variable_value_other'
  | 'elevated_set'
  | 'elevated_extension'
  | 'sys_metadata'
  | 'cmdb'
  | 'default'
  | 'table_not_found'
  | 'hierarchy_unknown';

export interface TableClassification {
  readonly table: string;
  /** The tier a write needs, or `denied` when no tier allows it. */
  readonly tier: OptInTier | 'denied';
  readonly reason: ClassificationReason;
  /** The class chain, table first and root last, when it was read. */
  readonly hierarchy?: readonly string[];
  /** For `hierarchy_unknown`: the error code of the failed lookup, if any. */
  readonly errorCode?: ErrorCode;
}

export interface ClassifyContext {
  /** For `sys_variable_value`: the row's `document` (from the new values, or read first). */
  readonly variableValueDocument?: string;
}

// ---------------------------------------------------------------------------
// Classifier

export const HIERARCHY_TTL_MS = 60 * 60 * 1000;
export const HIERARCHY_MAX_TABLES = 10_000;
export const HIERARCHY_MAX_DEPTH = 20;
/** Upper bound on password fields read for one table chain. */
const MAX_PASSWORD_FIELDS = 1000;

export interface TableClassifierOptions {
  readonly ttlMs?: number;
  readonly maxTables?: number;
  readonly now?: () => number;
}

interface ParentEntry {
  readonly parent: string | null;
  readonly expires: number;
}

class HierarchyUnknown extends Error {
  readonly reason: 'table_not_found' | 'hierarchy_unknown';
  readonly errorCode: ErrorCode | undefined;

  constructor(reason: 'table_not_found' | 'hierarchy_unknown', errorCode?: ErrorCode) {
    super(reason);
    this.reason = reason;
    this.errorCode = errorCode;
  }
}

function unknownError(err: HierarchyUnknown, table: string): SnError {
  if (err.reason === 'table_not_found') {
    return new SnError('NOT_FOUND', `Table ${table} was not found`, {
      hint: 'Check the table name with table_find.',
    });
  }
  return new SnError(
    err.errorCode ?? 'SN_UNAVAILABLE',
    `Could not read the class hierarchy of table ${table}`,
  );
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const v = record[key];
  return typeof v === 'string' ? v : undefined;
}

/** One classifier per instance. Parent links are cached for an hour; failures are not cached. */
export class TableClassifier {
  readonly #client: SnClient;
  readonly #ttlMs: number;
  readonly #maxTables: number;
  readonly #now: () => number;
  readonly #parents = new Map<string, ParentEntry>();
  readonly #inflight = new Map<string, Promise<string | null>>();
  readonly #passwords = new Map<
    string,
    { fields: Promise<ReadonlySet<string>>; expires: number }
  >();

  constructor(client: SnClient, options: TableClassifierOptions = {}) {
    this.#client = client;
    this.#ttlMs = options.ttlMs ?? HIERARCHY_TTL_MS;
    this.#maxTables = options.maxTables ?? HIERARCHY_MAX_TABLES;
    this.#now = options.now ?? Date.now;
  }

  /** Number of cached parent links (for tests and diagnostics). */
  get cacheSize(): number {
    return this.#parents.size;
  }

  /** Classifies a write target. Throws only for an invalid table name. */
  async classify(table: string, context: ClassifyContext = {}): Promise<TableClassification> {
    const t = tableName(table);

    if (isDenylisted(t)) return { table: t, tier: 'denied', reason: 'denylist' };
    if (t === VARIABLE_VALUE_TABLE) {
      return context.variableValueDocument === ATF_STEP_TABLE
        ? { table: t, tier: 'atf', reason: 'atf_variable_value' }
        : { table: t, tier: 'elevated', reason: 'variable_value_other' };
    }
    if (isAtfTable(t)) return { table: t, tier: 'atf', reason: 'atf_set' };
    if (isElevatedByName(t)) return { table: t, tier: 'elevated', reason: 'elevated_set' };

    const hierarchy = await this.#chain(t);
    if (hierarchy instanceof HierarchyUnknown) {
      return {
        table: t,
        tier: 'elevated',
        reason: hierarchy.reason,
        ...(hierarchy.errorCode === undefined ? {} : { errorCode: hierarchy.errorCode }),
      };
    }

    const ancestors = hierarchy.slice(1);
    if (ancestors.some(isDenylisted)) {
      return { table: t, tier: 'denied', reason: 'denylist_extension', hierarchy };
    }
    if (ancestors.some(isElevatedByName)) {
      return { table: t, tier: 'elevated', reason: 'elevated_extension', hierarchy };
    }
    if (ancestors.includes(METADATA_ROOT)) {
      return { table: t, tier: 'elevated', reason: 'sys_metadata', hierarchy };
    }
    if (hierarchy.some((name) => CMDB_TABLES.has(name))) {
      return { table: t, tier: 'cmdb_write', reason: 'cmdb', hierarchy };
    }
    return { table: t, tier: 'write', reason: 'default', hierarchy };
  }

  /**
   * The class chain of `table`, table first and root last. Throws `NOT_FOUND` for a missing
   * table, or the lookup's error code (default `SN_UNAVAILABLE`) when it can't be read.
   */
  async hierarchy(table: string): Promise<string[]> {
    const t = tableName(table);
    const chain = await this.#chain(t);
    if (chain instanceof HierarchyUnknown) throw unknownError(chain, t);
    return chain;
  }

  async #chain(table: string): Promise<string[] | HierarchyUnknown> {
    const chain: string[] = [];
    let current: string | null = table;
    while (current !== null) {
      if (chain.includes(current) || chain.length >= HIERARCHY_MAX_DEPTH) {
        return new HierarchyUnknown('hierarchy_unknown');
      }
      chain.push(current);
      try {
        current = await this.#parentOf(current, chain.length === 1);
      } catch (err) {
        // #fetchParent throws nothing but HierarchyUnknown.
        return err as HierarchyUnknown;
      }
    }
    return chain;
  }

  /**
   * Names of the `password` / `password2` fields on `table`, including inherited ones
   * (SPEC §6.3 item 1). Throws when they can't be read; callers must fail closed.
   */
  passwordFields(table: string): Promise<ReadonlySet<string>> {
    const t = tableName(table);
    const now = this.#now();
    const hit = this.#passwords.get(t);
    if (hit !== undefined && hit.expires > now) return hit.fields;
    const fields = this.#fetchPasswordFields(t);
    this.#passwords.set(t, { fields, expires: now + this.#ttlMs });
    fields.catch(() => {
      if (this.#passwords.get(t)?.fields === fields) this.#passwords.delete(t);
    });
    return fields;
  }

  async #fetchPasswordFields(table: string): Promise<ReadonlySet<string>> {
    const chain = await this.#chain(table);
    if (chain instanceof HierarchyUnknown) throw unknownError(chain, table);
    const { records } = await listRecords(this.#client, 'sys_dictionary', {
      query: `nameIN${chain.join(',')}^internal_type=password^ORinternal_type=password2`,
      fields: ['element'],
      limit: MAX_PASSWORD_FIELDS,
    });
    const out = new Set<string>();
    for (const r of records) {
      const element = stringField(r, 'element');
      if (element !== undefined && element !== '') out.add(element);
    }
    return out;
  }

  #parentOf(table: string, first: boolean): Promise<string | null> {
    const now = this.#now();
    const hit = this.#parents.get(table);
    if (hit !== undefined && hit.expires > now) return Promise.resolve(hit.parent);
    const pending = this.#inflight.get(table);
    if (pending !== undefined) return pending;

    const fetch = this.#fetchParent(table, first)
      .then((parent) => {
        this.#remember(table, parent);
        return parent;
      })
      .finally(() => {
        this.#inflight.delete(table);
      });
    this.#inflight.set(table, fetch);
    return fetch;
  }

  #remember(table: string, parent: string | null): void {
    this.#parents.delete(table);
    while (this.#parents.size >= this.#maxTables) {
      // Map keeps insertion order: drop the oldest entry.
      const oldest = this.#parents.keys().next().value as string;
      this.#parents.delete(oldest);
    }
    this.#parents.set(table, { parent, expires: this.#now() + this.#ttlMs });
  }

  async #fetchParent(table: string, first: boolean): Promise<string | null> {
    let records: Record<string, unknown>[];
    try {
      ({ records } = await listRecords(this.#client, 'sys_db_object', {
        query: `name=${table}`,
        fields: ['name', 'super_class.name'],
        limit: 2,
      }));
    } catch (err) {
      throw new HierarchyUnknown(
        'hierarchy_unknown',
        err instanceof SnError ? err.code : undefined,
      );
    }
    const row = records.find((r) => stringField(r, 'name') === table);
    if (row === undefined) {
      // The target itself missing (or hidden by an ACL) vs. a broken link further up.
      throw new HierarchyUnknown(first ? 'table_not_found' : 'hierarchy_unknown');
    }
    // A root has `"super_class.name": ""` (seen on the PDI). A missing or odd value is not
    // taken as a root: that would fail open.
    const parent = stringField(row, 'super_class.name');
    if (parent === '') return null;
    if (parent === undefined || !TABLE_NAME.test(parent)) {
      throw new HierarchyUnknown('hierarchy_unknown');
    }
    return parent;
  }
}

// ---------------------------------------------------------------------------
// Errors

/** The tool error for a denylisted table. */
export function deniedTableError(classification: TableClassification): SnError {
  return new SnError(
    'TIER_DISABLED',
    `Table ${classification.table} can never be written through switchboard.`,
    {
      hint: 'It holds credentials, security data or the schema itself. Make this change in the ServiceNow UI.',
      data: { table: classification.table, reason: classification.reason },
    },
  );
}
