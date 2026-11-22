/**
 * "Who am I?" queries (SPEC §8.1 `instance_check`, §4.5 role discovery).
 *
 * Both use only server-constant queries: the current user comes from
 * `sys_id=javascript:gs.getUserID()` (SPEC §10.2.4), and roles from `sys_user_has_role` for that
 * sys_id. No user input reaches these queries.
 */
import { sysId } from '../validation/identifiers.js';
import type { SnClient } from './client.js';
import { SnError } from './errors.js';
import { tableListParams } from './paging.js';
import type { SnRecord } from './shape.js';
import { tableUrl } from './urls.js';

/** The row limit of the role lookup. A full page means the list may be incomplete. */
export const ROLE_LOOKUP_LIMIT = 500;

const CURRENT_USER_QUERY = 'sys_id=javascript:gs.getUserID()';

export interface IdentityQueryOptions {
  /** Pass false to never retry a 401 (role discovery, SPEC §4.5). Default true. */
  readonly retryUnauthorized?: boolean;
}

export interface CurrentUser {
  readonly sysId: string;
  readonly userName: string;
  readonly name: string;
}

export interface UserRoles {
  /** Distinct role names, sorted. */
  readonly roles: readonly string[];
  /** The lookup returned a full page; more roles may exist. */
  readonly truncated: boolean;
}

async function list(
  client: SnClient,
  table: string,
  params: Parameters<typeof tableListParams>[0],
  options: IdentityQueryOptions,
): Promise<SnRecord[]> {
  const url = tableUrl(client.origin, table, tableListParams(params));
  const res = await client.get<{ result?: unknown }>(url, {
    ...(options.retryUnauthorized === false ? { retryUnauthorized: false } : {}),
  });
  const result = res.body?.result;
  if (!Array.isArray(result)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: res.status,
    });
  }
  return result as SnRecord[];
}

function text(record: SnRecord, key: string): string {
  const v = record[key];
  return typeof v === 'string' ? v : '';
}

/** Reads the authenticated identity's own `sys_user` row. Throws `NOT_FOUND` unless exactly one. */
export async function readCurrentUser(
  client: SnClient,
  options: IdentityQueryOptions = {},
): Promise<CurrentUser> {
  const rows = await list(
    client,
    'sys_user',
    { query: CURRENT_USER_QUERY, fields: ['sys_id', 'user_name', 'name'], limit: 2 },
    options,
  );
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) {
    throw new SnError('NOT_FOUND', 'The current user record could not be read', {
      hint: 'The identity may lack read access to its own sys_user record.',
    });
  }
  return {
    sysId: sysId(row['sys_id'], 'sys_user.sys_id'),
    userName: text(row, 'user_name'),
    name: text(row, 'name'),
  };
}

/**
 * Reads the user's active role grants, inherited ones included (SPEC §4.5, §8.1: field
 * `role.name`, limit 500). Pending or inactive grants don't count.
 */
export async function readUserRoles(
  client: SnClient,
  userSysId: string,
  options: IdentityQueryOptions = {},
): Promise<UserRoles> {
  const rows = await list(
    client,
    'sys_user_has_role',
    {
      query: `user=${sysId(userSysId, 'user')}^state=active`,
      fields: ['role.name'],
      limit: ROLE_LOOKUP_LIMIT,
    },
    options,
  );
  const roles = [...new Set(rows.map((r) => text(r, 'role.name')))].filter((n) => n !== '').sort();
  return { roles, truncated: rows.length >= ROLE_LOOKUP_LIMIT };
}
