/**
 * Role-aware tool list (SPEC §2.5 step 3, §4.5, §6.2, §7.7).
 *
 * A convenience, not a security control: it only shortens the tool list, it fails open (an
 * instance whose roles are unknown never hides anything), and ServiceNow still decides every
 * call. Role names are held in memory only and never logged.
 */

/** `admin` counts as holding every role (SPEC §2.5 step 3, [verify on a PDI]). */
export const ADMIN_ROLE = 'admin';

export type RoleUnknownReason =
  /** `roleFilter` is `"off"`. */
  | 'role_filter_off'
  /** 401, 403, `AUTH_FAILED` or `AUTH_REQUIRED`. */
  | 'auth'
  /** The shared startup budget ran out. */
  | 'timeout'
  /** The response filled the row limit, so the list may be incomplete. */
  | 'limit_reached'
  /** `gs.getUserID()` did not match exactly one `sys_user` row. */
  | 'no_user'
  /** Any other failure (network, 5xx, unexpected response). */
  | 'error';

export type RoleState =
  | { readonly status: 'known'; readonly roles: ReadonlySet<string> }
  | { readonly status: 'unknown'; readonly reason: RoleUnknownReason };

export const ROLE_UNKNOWN_DETAIL: Readonly<Record<RoleUnknownReason, string>> = {
  role_filter_off: 'the role filter is off (roleFilter: "off")',
  auth: 'the identity could not be authenticated or was refused at startup',
  timeout: 'the role lookup did not finish within the startup budget',
  limit_reached: 'the identity has more roles than one lookup returns',
  no_user: 'the current user record could not be read',
  error: 'the role lookup failed at startup',
};

export function knownRoles(roles: Iterable<string>): RoleState {
  return { status: 'known', roles: new Set(roles) };
}

export function unknownRoles(reason: RoleUnknownReason): RoleState {
  return { status: 'unknown', reason };
}

/** True when the role set grants at least one of `required` (`admin` grants all). */
export function holdsAnyRole(roles: ReadonlySet<string>, required: readonly string[]): boolean {
  return roles.has(ADMIN_ROLE) || required.some((r) => roles.has(r));
}

/**
 * True when the identity on this instance is known to lack every required role. Unknown roles,
 * and tools without `requiredRoles`, never count as lacking.
 */
export function lacksRequiredRoles(
  state: RoleState,
  required: readonly string[] | undefined,
): boolean {
  if (required === undefined || required.length === 0) return false;
  if (state.status === 'unknown') return false;
  return !holdsAnyRole(state.roles, required);
}

/** The role filter's verdict for one tool across all instances (SPEC §2.5 step 3). */
export function hiddenByRoles(
  required: readonly string[] | undefined,
  states: readonly RoleState[],
): boolean {
  if (required === undefined || required.length === 0 || states.length === 0) return false;
  return states.every((s) => lacksRequiredRoles(s, required));
}

/** "itil, itil_admin or admin": the roles that would grant access, `admin` last. */
export function formatRoleChoice(required: readonly string[]): string {
  const names = [...new Set(required.filter((r) => r !== ADMIN_ROLE)), ADMIN_ROLE];
  if (names.length === 1) return ADMIN_ROLE;
  return `${names.slice(0, -1).join(', ')} or ${ADMIN_ROLE}`;
}

/** The SPEC §7.7 403 hint for a tool whose required roles the identity lacks. */
export function missingRoleHint(alias: string, required: readonly string[]): string {
  return `Your roles on ${alias} don't include ${formatRoleChoice(required)}. Ask a ServiceNow administrator for one of these roles, then restart the server.`;
}
