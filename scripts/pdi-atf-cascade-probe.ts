/**
 * Read-only metadata probe for M27 (proposal 1.25 §5): what deleting a temporary ATF suite would
 * do to its run results. Reads `sys_dictionary` for every reference to `sys_atf_test_suite` and
 * `sys_atf_test_suite_result` (with the reference cascade rule), and the own fields of the result
 * tables, to see whether a result keeps the suite or test name on its own. Host-locked to the
 * owner PDI; GET only; prints metadata, no record values.
 *
 *   npm run pdi:atf:cascade-probe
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

const RESULT_TABLES = [
  'sys_atf_test_suite_result',
  'sys_atf_test_result',
  'sys_atf_test_result_step',
  'sys_atf_test_suite_test',
];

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
  const list = (table: string, query: string, fields: string[], limit = 200) =>
    listRecords(client, table, { query, fields, limit });

  // 1. Every reference to the suite and suite-result tables, with its cascade rule.
  for (const target of ['sys_atf_test_suite', 'sys_atf_test_suite_result', 'sys_atf_test']) {
    const rows = await list(
      'sys_dictionary',
      `reference=${target}^internal_type=reference^ORinternal_type=glide_list`,
      ['name', 'element', 'internal_type', 'reference_cascade_rule'],
    );
    out(
      `references to ${target}`,
      rows.records.map((r) => ({
        table: s(r['name']),
        field: s(r['element']),
        type: s(r['internal_type']),
        cascade: s(r['reference_cascade_rule']) || '(empty)',
      })),
    );
  }

  // 2. Own fields of the result tables: does a result keep names on its own?
  for (const table of RESULT_TABLES) {
    const rows = await list(
      'sys_dictionary',
      `name=${table}^elementISNOTEMPTY`,
      ['element', 'internal_type', 'reference'],
      300,
    );
    out(
      `fields of ${table}`,
      rows.records.map(
        (r) =>
          `${s(r['element'])}:${s(r['internal_type'])}${s(r['reference']) ? `->${s(r['reference'])}` : ''}`,
      ),
    );
  }

  // 3. The choice values of the cascade rule, to read the codes above.
  const choices = await list(
    'sys_choice',
    'name=sys_dictionary^element=reference_cascade_rule^language=en',
    ['value', 'label'],
  );
  out(
    'reference_cascade_rule choices',
    choices.records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
  );
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError && err.httpStatus === 401) {
      log.error('the PDI refused the credentials (401); not retrying');
    } else {
      log.error('probe failed', { err });
    }
    process.exitCode = 1;
  },
);
