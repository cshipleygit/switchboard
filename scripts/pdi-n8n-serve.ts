/**
 * Serves switchboard over Streamable HTTP for the n8n example (M30, SPEC 1.22), PDI only.
 *
 *   npm run build
 *   npm run pdi:n8n-serve -- read     # agent endpoint: 127.0.0.1:8765, --read-only
 *   npm run pdi:n8n-serve -- write    # post-approval endpoint: 127.0.0.1:8767, tier write
 *
 * Optional `--config <file>`; the default is `examples/n8n-triage/switchboard.<role>.json`
 * (git-ignored, copied from the `.example.json` template). Credentials come from the environment
 * (`node --env-file=.env`) through the config's `env:` references and are never printed.
 *
 * Before anything listens, it refuses to start unless:
 * - the config's only instance is the owner PDI (`ALLOWED_ORIGIN`), `development`, basic auth;
 * - the tiers match the role (read: none; write: exactly `write`);
 * - the config holds at least one token hash, and every `http.allowedHosts` value uses the
 *   role's port;
 * - one identity read succeeds (no retry: a 401 stops here, so a wrong password isn't repeated).
 * The bind is always 127.0.0.1; there is no flag to change it.
 */
import { runServe } from '../src/cli/serve.js';
import { createAuthProvider } from '../src/auth/provider.js';
import { loadConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { readCurrentUser } from '../src/sn/identity.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const ROLES = {
  read: { port: 8765, tiers: [] as string[], readOnly: true },
  write: { port: 8767, tiers: ['write'], readOnly: false },
} as const;
type Role = keyof typeof ROLES;

const log = createLogger({ level: 'info' });

function refuse(message: string): never {
  log.error(`pdi-n8n-serve refused: ${message}; nothing was sent`);
  process.exit(2);
}

function parseArgs(argv: readonly string[]): { role: Role; configPath: string } {
  const [role, ...rest] = argv;
  if (role !== 'read' && role !== 'write') refuse('first argument must be read or write');
  let configPath = `examples/n8n-triage/switchboard.${role}.json`;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--config' && rest[i + 1] !== undefined) {
      configPath = rest[++i] as string;
    } else {
      refuse(`unknown argument ${JSON.stringify(rest[i])}`);
    }
  }
  return { role, configPath };
}

async function main(): Promise<void> {
  const { role, configPath } = parseArgs(process.argv.slice(2));
  const spec = ROLES[role];
  const loaded = await loadConfig({ configPath });
  const { config } = loaded;

  const aliases = Object.keys(config.instances);
  const instance = config.instances[aliases[0] ?? ''];
  if (aliases.length !== 1 || instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    refuse('the config must have exactly one instance, the owner PDI');
  }
  if (instance.environment !== 'development') refuse('the instance must be "development"');
  if (instance.auth.mode !== 'basic') refuse('the example uses basic auth');
  if (JSON.stringify(instance.tiers) !== JSON.stringify(spec.tiers)) {
    refuse(`the ${role} config must have tiers ${JSON.stringify(spec.tiers)}`);
  }
  if (config.http.tokenHashes.length === 0) {
    refuse(`no token: run \`node dist/bin.js token create --config ${configPath}\` first`);
  }
  if (config.http.allowedHosts.some((h) => !h.endsWith(`:${String(spec.port)}`))) {
    refuse(`every http.allowedHosts value must use port ${String(spec.port)}`);
  }

  // One identity read, no retry on 401.
  const alias = aliases[0] as string;
  const auth = createAuthProvider(await resolveAuth(instance.auth, alias, new SecretResolver()), {
    alias,
    origin: instance.url,
    environment: instance.environment,
    timeouts: instance.timeouts,
    logger: log,
  });
  const client = new SnClient({
    alias,
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });
  await readCurrentUser(client, { retryUnauthorized: false });
  log.info('pdi-n8n-serve: identity check passed', { role });

  const handle = await runServe({
    config: configPath,
    transport: 'http',
    host: '127.0.0.1',
    port: String(spec.port),
    readOnly: spec.readOnly,
    logLevel: 'info',
  });
  log.info('pdi-n8n-serve: serving; Ctrl+C stops', {
    role,
    url: handle.url,
    allowedHosts: config.http.allowedHosts,
  });
  const stop = () => {
    void handle.close().then(() => process.exit(0));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

main().catch((err: unknown) => {
  if (err instanceof SnError) {
    log.error('pdi-n8n-serve stopped', {
      code: err.code,
      message: err.message,
      httpStatus: err.httpStatus,
    });
  } else {
    log.error('pdi-n8n-serve stopped', { err });
  }
  process.exitCode = 1;
});
