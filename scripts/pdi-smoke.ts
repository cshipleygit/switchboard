/**
 * Read-only smoke check against the owner's PDI, through switchboard's own client (M4, M5).
 *
 *   npm run pdi:smoke                                  # SN_AUTH_MODE from .env (default basic)
 *   npm run pdi:smoke -- --mode oauth_password
 *   npm run pdi:smoke -- --mode oauth_client_credentials
 *
 * OAuth modes keep tokens in memory only (no credential store), so nothing is left behind.
 * Runs ONLY against https://dev437542.service-now.com (hard-coded; anything else exits before
 * any request). Credentials come from the environment (`node --env-file=.env`), resolved as
 * `env:` references, and are never printed. Two GET calls: the integration user's own sys_user
 * record (server-side `gs.getUserID()`) and its role names. Logs go to stderr, redacted.
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { ConfigError } from '../src/config/errors.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';
import { sysId } from '../src/validation/identifiers.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
// `--debug` logs each request's path, status and attempt (never bodies or headers).
const log = createLogger({ level: process.argv.includes('--debug') ? 'debug' : 'info' });

const SMOKE_MODES = ['basic', 'oauth_password', 'oauth_client_credentials'] as const;

function modeArg(argv: readonly string[]): string | undefined {
  const i = argv.indexOf('--mode');
  return i === -1 ? undefined : argv[i + 1];
}

async function main(): Promise<number> {
  const requested = modeArg(process.argv.slice(2));
  if (requested !== undefined) {
    if (!(SMOKE_MODES as readonly string[]).includes(requested)) {
      log.error('unsupported --mode', { allowed: SMOKE_MODES });
      return 2;
    }
    process.env['SN_AUTH_MODE'] = requested;
  }
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    log.error('host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent');
    return 2;
  }
  if (instance.auth.mode === 'oauth_user') {
    log.error('pdi-smoke does not support oauth_user (per-user login arrives in M6)');
    return 2;
  }

  const auth = createAuthProvider(
    await resolveAuth(instance.auth, 'default', new SecretResolver()),
    {
      alias: 'pdi',
      origin: instance.url,
      environment: instance.environment,
      timeouts: instance.timeouts,
      logger: log,
    },
  );
  const client = new SnClient({
    alias: 'pdi',
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });

  // 1. Who am I? A server-constant query; no user input involved.
  const started = Date.now();
  const me = await listRecords(client, 'sys_user', {
    query: 'sys_id=javascript:gs.getUserID()',
    fields: ['sys_id', 'active', 'identity_type', 'internal_integration_user'],
    limit: 2,
  });
  const roundTripMs = Date.now() - started;
  const user = me.records[0];
  if (me.records.length !== 1 || user === undefined) {
    log.error('expected exactly one sys_user record for gs.getUserID()', {
      found: me.records.length,
    });
    return 1;
  }
  const userId = sysId(user['sys_id'], 'sys_user.sys_id');

  // 2. Role names (no other user data).
  const roles = await listRecords(client, 'sys_user_has_role', {
    query: `user=${userId}`,
    fields: ['role.name'],
    limit: 500,
  });
  const roleNames = [...new Set(roles.records.map((r) => String(r['role.name'] ?? '')))]
    .filter((n) => n !== '')
    .sort();

  log.info('pdi-smoke ok', {
    instance: instance.url,
    authMode: auth.mode,
    environment: instance.environment,
    roundTripMs,
    identityResolved: true,
    active: user['active'],
    identityType: user['identity_type'],
    internalIntegrationUser: user['internal_integration_user'],
    roleCount: roleNames.length,
    roles: roleNames,
  });
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('pdi-smoke failed', {
        code: err.code,
        message: err.message,
        hint: err.hint,
        httpStatus: err.httpStatus,
        snError: err.snError, // ServiceNow's own message/detail, already redacted
      });
    } else if (err instanceof ConfigError) {
      log.error('pdi-smoke config error', { code: err.code, message: err.message });
    } else {
      log.error('pdi-smoke crashed', { err });
    }
    process.exitCode = 1;
  },
);
