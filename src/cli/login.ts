/**
 * `switchboard login <alias>` (SPEC §4.3): per-user sign-in for an `oauth_user` instance.
 * The person signs in in their own browser; afterwards a read-only `sys_user` lookup shows
 * who is signed in.
 */
import { loginWithBrowser, LOGIN_TIMEOUT_MS } from '../auth/oauth-user-pkce.js';
import { resolveAuth, SecretResolver } from '../config/secrets.js';
import type { Logger } from '../logging/logger.js';
import { unregisterSecret } from '../logging/redact.js';
import { SnClient } from '../sn/client.js';
import { SnError } from '../sn/errors.js';
import { listRecords } from '../sn/paging.js';
import {
  authContextFor,
  loadInstance,
  type CliEnvironment,
  type ConfigFlags,
  type LoadedInstance,
} from './instance.js';
import { printable, type CliIo } from './io.js';

export interface LoginFlags extends ConfigFlags {
  /** False with `--no-browser`: only print the URL. */
  readonly browser: boolean;
}

export interface LoginDeps extends CliEnvironment {
  readonly io: CliIo;
  readonly logger: Logger;
  readonly openBrowser: (url: string) => Promise<void>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export async function runLogin(alias: string, flags: LoginFlags, deps: LoginDeps): Promise<number> {
  const li = await loadInstance(alias, flags, deps);
  const auth = li.instance.auth;
  if (auth.mode !== 'oauth_user') {
    deps.io.err(
      `Instance "${alias}" uses auth mode ${auth.mode}. "switchboard login" is only for ` +
        'oauth_user (per-user sign-in); the other modes read their credentials from the config.\n',
    );
    return 1;
  }
  const resolved = await resolveAuth(
    auth,
    alias,
    new SecretResolver({
      keychain: li.store,
      ...(deps.env === undefined ? {} : { env: deps.env }),
    }),
  );
  /* v8 ignore next -- resolveAuth keeps the mode; this only narrows the type */
  if (resolved.mode !== 'oauth_user') return 1;
  if (li.storeFallbackReason !== undefined) {
    deps.io.err(`Note: the sign-in goes to credentials.json because ${li.storeFallbackReason}.\n`);
  }

  const minutes = Math.round((deps.timeoutMs ?? LOGIN_TIMEOUT_MS) / 60_000);
  const result = await loginWithBrowser({
    creds: resolved,
    ctx: authContextFor(li, deps.logger, deps.dispatcher),
    ...(flags.browser ? { openBrowser: deps.openBrowser } : {}),
    showUrl: (url, how) => {
      deps.io.err(
        how === 'auto'
          ? `Opening your browser to sign in to ${alias}. If it does not open, visit:\n  ${url}\n`
          : `Open this URL in your browser to sign in to ${alias}:\n  ${url}\n`,
      );
      deps.io.err(`Waiting up to ${minutes} minutes for the sign-in (Ctrl+C cancels)...\n`);
    },
    ...(deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs }),
    ...(deps.signal === undefined ? {} : { signal: deps.signal }),
  });

  const where = result.store === 'keychain' ? 'the OS keychain' : 'credentials.json';
  try {
    const userName = await whoAmI(li, result.accessToken, deps);
    deps.io.out(`Signed in to ${alias} (${li.instance.url}) as ${userName}. Saved in ${where}.\n`);
    return 0;
  } catch (err) {
    deps.io.err(
      `Signed in and saved in ${where}, but reading your own user record failed: ` +
        `${err instanceof SnError ? `${err.code}: ${err.message}` : 'unexpected error'}\n`,
    );
    if (err instanceof SnError && err.httpStatus === 403) {
      deps.io.err(
        'Hint: add the "useraccount" auth scope to the OAuth entity; without it ServiceNow issues tokens that REST calls reject with 403.\n',
      );
    } else if (err instanceof SnError && err.hint !== undefined) {
      deps.io.err(`Hint: ${err.hint}\n`);
    }
    return 1;
  } finally {
    unregisterSecret(result.accessToken);
  }
}

/** The signed-in user's `user_name`, via a server-side constant query (no user input). */
async function whoAmI(li: LoadedInstance, accessToken: string, deps: LoginDeps): Promise<string> {
  const header = `Bearer ${accessToken}`;
  const client = new SnClient({
    alias: li.alias,
    origin: li.instance.url,
    environment: li.instance.environment,
    auth: {
      mode: 'oauth_user',
      identity: 'per-user',
      getAuthHeader: () => Promise.resolve(header),
      onUnauthorized: () => Promise.resolve(false),
    },
    timeouts: li.instance.timeouts,
    logger: deps.logger,
    ...(deps.dispatcher === undefined ? {} : { dispatcher: deps.dispatcher }),
  });
  const me = await listRecords(client, 'sys_user', {
    query: 'sys_id=javascript:gs.getUserID()',
    fields: ['user_name'],
    limit: 2,
  });
  const name = me.records.length === 1 ? me.records[0]?.['user_name'] : undefined;
  if (typeof name !== 'string' || name === '') {
    throw new SnError('SN_UNAVAILABLE', 'The instance did not return exactly one user record');
  }
  return printable(name);
}
