/**
 * Startup role discovery (SPEC §4.5).
 *
 * Reads the identity's roles on every instance in parallel within one shared budget (5 s by
 * default). Any failure, timeout, auth refusal or a full 500-row page makes that instance
 * "unknown", which never hides a tool. Never retries a 401 and never opens a browser (the
 * `oauth_user` provider reports `AUTH_REQUIRED` instead). Role names stay in memory and are never
 * logged; only the reason for "unknown" is.
 */
import { ConfigError } from '../config/errors.js';
import {
  knownRoles,
  unknownRoles,
  type RoleState,
  type RoleUnknownReason,
} from '../permissions/roles.js';
import { SnError } from '../sn/errors.js';
import { readCurrentUser, readUserRoles } from '../sn/identity.js';
import type { InstanceRuntime, ServerRuntime } from './runtime.js';

export const ROLE_DISCOVERY_BUDGET_MS = 5000;

const AUTH_CODES = new Set([
  'AUTH_FAILED',
  'AUTH_REQUIRED',
  'SN_FORBIDDEN',
  'CREDENTIALS_UNRESOLVED',
]);

export function unknownReasonFor(err: unknown): RoleUnknownReason {
  if (err instanceof SnError) {
    if (AUTH_CODES.has(err.code) || err.httpStatus === 401 || err.httpStatus === 403) return 'auth';
    if (err.code === 'NOT_FOUND') return 'no_user';
    return 'error';
  }
  if (err instanceof ConfigError) return 'auth';
  return 'error';
}

async function lookup(instance: InstanceRuntime): Promise<RoleState> {
  try {
    const client = await instance.client();
    const user = await readCurrentUser(client, { retryUnauthorized: false });
    const { roles, truncated } = await readUserRoles(client, user.sysId, {
      retryUnauthorized: false,
    });
    return truncated ? unknownRoles('limit_reached') : knownRoles(roles);
  } catch (err) {
    return unknownRoles(unknownReasonFor(err));
  }
}

export interface DiscoveryOptions {
  readonly budgetMs?: number;
}

/** Runs discovery and records the result on the runtime. Resolves within the budget. */
export async function discoverRoles(
  runtime: ServerRuntime,
  options: DiscoveryOptions = {},
): Promise<ReadonlyMap<string, RoleState>> {
  const states = new Map<string, RoleState>();
  if (runtime.config.roleFilter === 'off') {
    for (const i of runtime.instances) states.set(i.alias, unknownRoles('role_filter_off'));
  } else {
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, options.budgetMs ?? ROLE_DISCOVERY_BUDGET_MS);
      timer.unref();
    });
    const all = Promise.all(
      runtime.instances.map(async (i) => {
        const state = await lookup(i);
        // Results that arrive after the deadline are ignored (the map is read once, below).
        if (!states.has(i.alias)) states.set(i.alias, state);
      }),
    );
    await Promise.race([all, deadline]);
    clearTimeout(timer);
    for (const i of runtime.instances) {
      if (!states.has(i.alias)) states.set(i.alias, unknownRoles('timeout'));
    }
  }

  const snapshot = new Map(states);
  for (const [alias, state] of snapshot) {
    if (state.status === 'unknown') {
      runtime.logger.info('roles unknown; the role filter hides nothing for this instance', {
        instance: alias,
        reason: state.reason,
      });
    }
  }
  runtime.setRoleStates(snapshot);
  return snapshot;
}
