/**
 * `switchboard doctor [alias]` (SPEC §13): read-only diagnostics, one section per instance.
 *
 * Checks, in order: config validity, the credential store, then for each instance: secret
 * presence (never the values), tiers, connectivity + sign-in + identity, roles, the optional
 * plugin APIs (SN-CHG, SN-SC, SN-KM, SN-CICD) and the ATF prerequisites. Every request is a GET
 * through the normal client (so the host and URL rules apply), and no 401 is retried. Each
 * problem prints a fix. Exit code 1 when any check fails; warnings don't fail it.
 */
import { refreshAccount } from '../auth/accounts.js';
import { openCredentialStore, type CredentialStore } from '../auth/credential-store.js';
import { ConfigError } from '../config/errors.js';
import { loadConfig, type LoadedConfig } from '../config/load.js';
import { credentialsPath } from '../config/paths.js';
import { parseSecretRef } from '../config/secrets.js';
import { createLogger } from '../logging/logger.js';
import { redactString } from '../logging/redact.js';
import { resolveTierState } from '../permissions/tiers.js';
import { defaultClientFactory, type ClientFactory } from '../server/runtime.js';
import { SnError } from '../sn/errors.js';
import { readCurrentUser, readUserRoles } from '../sn/identity.js';
import type { SnClient } from '../sn/client.js';
import { apiUrl, tableUrl } from '../sn/urls.js';
import type { CliEnvironment, ConfigFlags, InstanceConfig } from './instance.js';
import { printable, type CliIo } from './io.js';

export interface DoctorDeps extends CliEnvironment {
  readonly io: CliIo;
  /** Tests replace the client builder. */
  readonly clientFactory?: ClientFactory;
}

type Status = 'ok' | 'warn' | 'fail' | 'info';

interface Check {
  readonly status: Status;
  readonly text: string;
  readonly fix?: string;
}

const TAG: Record<Status, string> = {
  ok: '[ok]  ',
  warn: '[warn]',
  fail: '[FAIL]',
  info: '[info]',
};

/** SPEC §4.2: the Basic-auth 401 hint, printed on an AUTH_FAILED for a shared identity. */
export const BASIC_401_HINT =
  'ServiceNow answered 401 although the account may sign in to the UI. An account with Identity ' +
  'type "Human" can be refused for API calls; use a dedicated user with Identity type "Machine" ' +
  'and "Internal Integration User" checked. Also check the username and password. switchboard ' +
  'does not retry, so a wrong password cannot lock the account.';

function describeError(err: unknown): string {
  if (err instanceof SnError) return `${err.code}: ${redactString(err.message)}`;
  if (err instanceof ConfigError) return `${err.code}: ${err.message}`;
  return err instanceof Error ? redactString(err.message) : 'unknown error';
}

class Report {
  failed = false;
  constructor(readonly io: CliIo) {}

  heading(text: string): void {
    this.io.out(`\n${printable(text)}\n`);
  }

  add(check: Check): void {
    if (check.status === 'fail') this.failed = true;
    this.io.out(`${TAG[check.status]} ${printable(check.text)}\n`);
    if (check.fix !== undefined) this.io.out(`       Fix: ${printable(check.fix)}\n`);
  }
}

// ---------------------------------------------------------------------------

async function secretChecks(
  alias: string,
  instance: InstanceConfig,
  store: CredentialStore,
  env: NodeJS.ProcessEnv,
): Promise<{ checks: Check[]; allPresent: boolean }> {
  const checks: Check[] = [];
  let allPresent = true;
  for (const [field, value] of Object.entries(instance.auth)) {
    if (typeof value !== 'string') continue;
    const ref = parseSecretRef(value);
    if (ref === null) continue; // a literal identifier such as a username
    let present: boolean;
    let where: string;
    if (ref.kind === 'env') {
      present = (env[ref.name] ?? '') !== '';
      where = `environment variable ${ref.name}`;
    } else {
      where = `keychain account ${ref.account}`;
      try {
        present = (await store.get(ref.account)) !== null;
      } catch {
        present = false;
        where += ' (the credential store could not be read)';
      }
    }
    if (present) checks.push({ status: 'ok', text: `auth.${field}: ${where} is set` });
    else {
      allPresent = false;
      checks.push({
        status: 'fail',
        text: `auth.${field}: ${where} is not set`,
        fix:
          ref.kind === 'env'
            ? `set ${ref.name} in the environment the server starts with (or pass --env-file)`
            : 'run `switchboard setup` again, or store the value in the keychain under that account',
      });
    }
  }
  if (instance.auth.mode === 'oauth_user') {
    let signedIn: boolean;
    try {
      signedIn = (await store.get(refreshAccount(alias))) !== null;
    } catch {
      signedIn = false;
    }
    if (signedIn) checks.push({ status: 'ok', text: 'a sign-in is stored for this instance' });
    else {
      allPresent = false;
      checks.push({
        status: 'fail',
        text: 'no stored sign-in for this instance',
        fix: `run \`switchboard login ${alias}\``,
      });
    }
  }
  return { checks, allPresent };
}

function authFix(instance: InstanceConfig, alias: string, err: SnError): string {
  if (err.code === 'AUTH_REQUIRED') return `run \`switchboard login ${alias}\``;
  if (instance.auth.mode === 'basic' || instance.auth.mode === 'oauth_password') {
    return BASIC_401_HINT;
  }
  return 'check the OAuth client id and secret, and that the OAuth entity allows this grant';
}

async function probe(
  report: Report,
  label: string,
  run: () => Promise<string>,
  missingFix: string,
): Promise<void> {
  try {
    report.add({ status: 'ok', text: `${label}: ${await run()}` });
  } catch (err) {
    if (err instanceof SnError && (err.httpStatus === 401 || err.code === 'AUTH_FAILED')) {
      report.add({ status: 'warn', text: `${label}: refused the sign-in (${err.code})` });
    } else if (err instanceof SnError && err.code === 'SN_FORBIDDEN') {
      report.add({
        status: 'warn',
        text: `${label}: reachable, but this identity is not allowed to read it`,
        fix: missingFix,
      });
    } else {
      report.add({
        status: 'warn',
        text: `${label}: not available (${describeError(err)})`,
        fix: missingFix,
      });
    }
  }
}

async function instanceChecks(
  report: Report,
  alias: string,
  instance: InstanceConfig,
  loaded: LoadedConfig,
  deps: DoctorDeps,
  store: CredentialStore,
  factory: ClientFactory,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  report.heading(
    `Instance ${alias}: ${instance.url} (${instance.environment}, ${instance.auth.mode})`,
  );

  const tierState = resolveTierState(alias, instance, {
    allowProductionElevated: false,
    readOnly: loaded.readOnly,
    configSource: loaded.source.kind,
  });
  report.add({
    status: 'info',
    text: `tiers active: ${tierState.active.join(', ')}${
      Object.keys(tierState.blocked).length > 0
        ? `; blocked: ${Object.keys(tierState.blocked).join(', ')}`
        : ''
    }`,
  });

  const secrets = await secretChecks(alias, instance, store, env);
  for (const c of secrets.checks) report.add(c);
  if (!secrets.allPresent) {
    report.add({
      status: 'info',
      text: 'connectivity checks skipped until the secrets above are set',
    });
    return;
  }

  let client: SnClient;
  try {
    client = await factory(alias, instance);
  } catch (err) {
    report.add({ status: 'fail', text: `cannot build the client: ${describeError(err)}` });
    return;
  }

  // Connectivity, sign-in and identity in one read of the caller's own sys_user row.
  const started = Date.now();
  let userSysId: string;
  try {
    const user = await readCurrentUser(client, { retryUnauthorized: false });
    userSysId = user.sysId;
    report.add({
      status: 'ok',
      text: `signed in as ${user.userName === '' ? user.sysId : user.userName} (${String(Date.now() - started)} ms)`,
    });
  } catch (err) {
    if (err instanceof SnError && (err.code === 'AUTH_FAILED' || err.code === 'AUTH_REQUIRED')) {
      report.add({
        status: 'fail',
        text: `sign-in refused: ${describeError(err)}`,
        fix: authFix(instance, alias, err),
      });
    } else {
      report.add({
        status: 'fail',
        text: `cannot read the signed-in user: ${describeError(err)}`,
        fix: 'check the instance URL and that the instance is awake (a sleeping PDI answers with an error page)',
      });
    }
    return;
  }

  let roles: readonly string[] = [];
  try {
    const r = await readUserRoles(client, userSysId, { retryUnauthorized: false });
    roles = r.roles;
    report.add({
      status: r.truncated ? 'warn' : 'ok',
      text: `${String(r.roles.length)} roles${r.truncated ? ' (the lookup hit its row limit; the list is partial)' : ''}`,
    });
  } catch (err) {
    report.add({ status: 'warn', text: `roles could not be read: ${describeError(err)}` });
  }
  const has = (role: string) => roles.includes(role) || roles.includes('admin');

  // Plugin and API availability (read-only GETs).
  const get = (url: ReturnType<typeof apiUrl>) => client.get(url, { retryUnauthorized: false });
  await probe(
    report,
    'SN-CHG (Change Management API)',
    async () => {
      await get(apiUrl(client.origin, 'sn_chg_rest', ['change'], { sysparm_limit: 1 }));
      return 'available';
    },
    'the Change Management plugin may be missing; change tools use it',
  );
  await probe(
    report,
    'SN-SC (Service Catalog API)',
    async () => {
      await get(
        apiUrl(client.origin, 'sn_sc', ['servicecatalog', 'catalogs'], { sysparm_limit: 1 }),
      );
      return 'available';
    },
    'catalog tools need the Service Catalog API and a role that may read catalogs',
  );
  await probe(
    report,
    'SN-KM (Knowledge Management API)',
    async () => {
      await get(
        apiUrl(client.origin, 'sn_km_api', ['knowledge', 'articles'], { sysparm_limit: 1 }),
      );
      return 'available';
    },
    'the Knowledge Management API plugin may be missing; knowledge tools fall back to the Table API',
  );
  report.add({
    status: has('sn_cicd.sys_ci_automation') ? 'ok' : 'warn',
    text: has('sn_cicd.sys_ci_automation')
      ? 'SN-CICD: role sn_cicd.sys_ci_automation is held (no read-only endpoint exists to probe the API itself)'
      : 'SN-CICD: role sn_cicd.sys_ci_automation is not held (no read-only endpoint exists to probe the API itself)',
    ...(has('sn_cicd.sys_ci_automation')
      ? {}
      : { fix: 'the update set create/preview/commit tools need this role' }),
  });

  // ATF prerequisites.
  await probe(
    report,
    'ATF tables',
    async () => {
      await get(
        tableUrl(client.origin, 'sys_atf_test', { sysparm_limit: 1, sysparm_fields: 'sys_id' }),
      );
      return 'sys_atf_test is readable';
    },
    'ATF needs the Automated Test Framework plugin and a role such as atf_test_designer',
  );
  const runnerFix =
    'to run ATF tests, an admin sets sn_atf.runner.enabled to true (Automated Test Framework > Administration > Properties)';
  try {
    const res = await get(
      tableUrl(client.origin, 'sys_properties', {
        sysparm_query: 'name=sn_atf.runner.enabled',
        sysparm_fields: 'value',
        sysparm_limit: 1,
      }),
    );
    const rows = (res.body as { result?: unknown } | undefined)?.result;
    const row = Array.isArray(rows) ? (rows[0] as { value?: unknown } | undefined) : undefined;
    const value = typeof row?.value === 'string' ? row.value : undefined;
    report.add(
      value === 'true'
        ? { status: 'ok', text: 'ATF runner property: sn_atf.runner.enabled is true' }
        : {
            status: 'warn',
            text: `ATF runner property: sn_atf.runner.enabled is ${value ?? 'not set'}`,
            fix: runnerFix,
          },
    );
  } catch (err) {
    report.add({
      status: 'warn',
      text: `ATF runner property: could not be read (${describeError(err)})`,
      fix: runnerFix,
    });
  }
}

// ---------------------------------------------------------------------------

/** Runs the diagnostics. `alias` limits the instance sections. Returns the exit code. */
export async function runDoctor(
  alias: string | undefined,
  flags: ConfigFlags,
  deps: DoctorDeps,
): Promise<number> {
  const report = new Report(deps.io);
  const env = deps.env ?? process.env;
  report.io.out('switchboard doctor (read-only)\n');

  let loaded: LoadedConfig;
  try {
    loaded = await loadConfig({
      ...(flags.config === undefined ? {} : { configPath: flags.config }),
      ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
      env,
      ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
    });
  } catch (err) {
    const detail =
      err instanceof ConfigError && err.issues.length > 0
        ? `${err.code}\n${err.issues.map((i) => `       ${i.path}: ${i.message}`).join('\n')}`
        : describeError(err);
    report.add({
      status: 'fail',
      text: `config: ${detail}`,
      fix: 'run `switchboard setup`, or `switchboard config path` to see where the file should be',
    });
    return 1;
  }
  report.add({
    status: 'ok',
    text: `config: valid (${loaded.source.kind === 'file' ? loaded.source.path : 'environment variables'})`,
  });
  for (const w of loaded.warnings) report.add({ status: 'warn', text: w });

  if (alias !== undefined && loaded.config.instances[alias] === undefined) {
    report.add({
      status: 'fail',
      text: `unknown instance "${alias}"`,
      fix: `configured instances: ${Object.keys(loaded.config.instances).sort().join(', ')}`,
    });
    return 1;
  }

  const opened = await openCredentialStore(loaded.config.credentialStore, {
    filePath: credentialsPath(deps.pathContext),
    ...(deps.loadKeyring === undefined ? {} : { loadKeyring: deps.loadKeyring }),
    ...(deps.pathContext === undefined ? {} : { platform: deps.pathContext.platform }),
  }).catch((err: unknown) => {
    report.add({
      status: 'fail',
      text: `credential store: ${describeError(err)}`,
      fix: 'set credentialStore to "file", or make the OS keychain available',
    });
    return undefined;
  });
  if (opened === undefined) return 1;
  report.add({
    status: opened.store.kind === 'file' ? 'warn' : 'ok',
    text: `credential store: ${opened.store.kind}${opened.fallbackReason === undefined ? '' : ` (${opened.fallbackReason})`}`,
    ...(opened.store.kind === 'file'
      ? { fix: 'the file store is not encrypted; keep credentials.json private' }
      : {}),
  });

  const logger = createLogger({
    level: 'error',
    stream: { write: (line) => deps.io.err(line) },
  });
  const factory = deps.clientFactory ?? defaultClientFactory(logger, opened.store, env);
  const aliases = alias === undefined ? Object.keys(loaded.config.instances).sort() : [alias];
  for (const a of aliases) {
    await instanceChecks(
      report,
      a,
      loaded.config.instances[a] as InstanceConfig,
      loaded,
      deps,
      opened.store,
      factory,
      env,
    );
  }
  deps.io.out(report.failed ? '\nProblems found.\n' : '\nNo failures.\n');
  return report.failed ? 1 : 0;
}
