/**
 * Read-only metadata probe for M17 (SPEC §8.11): script/body fields of each developer artifact
 * table, and `sys_properties` fields. Host-locked to the owner PDI; GET only; prints field names,
 * types and counts, never record values.
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const log = createLogger({ level: 'info' });

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

async function main(): Promise<number> {
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    log.error('host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent');
    return 2;
  }
  if (instance.auth.mode === 'oauth_user') return 2;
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

  const tables = [
    'sys_script_include',
    'sys_script',
    'sys_script_client',
    'sys_ui_action',
    'sys_ui_policy',
    'sys_ui_script',
    'sys_ui_page',
    'sysauto_script',
    'sys_script_fix',
    'sys_security_acl',
    'sys_ws_definition',
    'sys_ws_operation',
    'sp_widget',
    'sys_properties',
  ];
  for (const table of tables) {
    const obj = await listRecords(client, 'sys_db_object', {
      query: `name=${table}`,
      fields: ['name', 'super_class.name', 'label'],
      limit: 2,
    });
    out(
      `table ${table}`,
      obj.records.map((r) => [s(r['name']), s(r['super_class.name'])]),
    );
    const dict = await listRecords(client, 'sys_dictionary', {
      query: `name=${table}^elementISNOTEMPTY`,
      fields: ['element', 'internal_type', 'max_length', 'mandatory'],
      limit: 300,
    });
    out(
      `fields ${table}`,
      dict.records
        .map(
          (r) =>
            `${s(r['element'])}:${s(r['internal_type'])}${s(r['mandatory']) === 'true' ? '!' : ''}`,
        )
        .sort(),
    );
  }
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('probe failed', {
        code: err.code,
        message: err.message,
        httpStatus: err.httpStatus,
        snError: err.snError,
      });
    } else {
      log.error('probe crashed', { err });
    }
    process.exitCode = 1;
  },
);
