/**
 * Read-only PDI check for the table classifier (M7, SPEC §6.3).
 *
 *   npm run pdi:classify
 *
 * Runs ONLY against https://dev437542.service-now.com (hard-coded; anything else exits before
 * any request). Basic auth from the environment (`node --env-file=.env`), never printed.
 * GET requests only, on metadata tables (`sys_db_object`, `sys_dictionary`). Stops at the
 * first authentication failure. Prints table names, tiers and class chains (no record data).
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { TableClassifier, isDenylisted } from '../src/permissions/classifier.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const log = createLogger({ level: 'info' });

const SAMPLE = [
  'incident',
  'task',
  'cmdb_ci',
  'cmdb_ci_server',
  'cmdb_ci_linux_server',
  'cmdb_rel_ci',
  'sys_script_include',
  'sys_atf_step',
  'atf_input_variable',
  'sys_variable_value',
  'sys_properties',
  'sys_ui_policy',
  'sys_hub_flow',
  'catalog_script_client',
  'sysauto_script',
  'sys_user',
  'sys_user_group',
  'kb_knowledge',
  'sys_choice',
  'sys_ui_view',
  'item_option_new',
  'oauth_entity',
];

const AUTH_CODES = new Set(['AUTH_FAILED', 'AUTH_REQUIRED']);

async function main(): Promise<number> {
  process.env['SN_AUTH_MODE'] = 'basic';
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) {
    log.error('host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent');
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
  // One plain request first, so a 401 stops everything (the classifier would swallow it).
  await listRecords(client, 'sys_db_object', {
    query: 'name=incident',
    fields: ['name'],
    limit: 1,
  });

  const classifier = new TableClassifier(client);
  const out: Record<string, unknown>[] = [];
  const classifyAll = async (tables: readonly string[]) => {
    for (const table of tables) {
      const c = await classifier.classify(table);
      if (c.errorCode !== undefined && AUTH_CODES.has(c.errorCode)) throw new Error('auth failed');
      let chain: readonly string[] | string = c.hierarchy ?? '';
      if (c.hierarchy === undefined) {
        try {
          chain = await classifier.hierarchy(table);
        } catch (err) {
          chain = err instanceof SnError ? `(${err.code})` : '(error)';
        }
      }
      out.push({ table, tier: c.tier, reason: c.reason, chain });
    }
  };

  // 1. The sample, plus one custom table if any exists.
  const custom = await listRecords(client, 'sys_db_object', {
    query: 'nameSTARTSWITHu_^ORnameSTARTSWITHx_^ORDERBYname',
    fields: ['name'],
    limit: 1,
  });
  const customName = custom.records[0]?.['name'];
  await classifyAll([...SAMPLE, ...(typeof customName === 'string' ? [customName] : [])]);

  // 2. Direct extensions of denylisted tables (does "deny extensions" catch anything legit?).
  const denyRoots = [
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
  ];
  const children = await listRecords(client, 'sys_db_object', {
    query: `super_class.nameIN${denyRoots.join(',')}^ORsuper_class.nameSTARTSWITHsyslog^ORDERBYname`,
    fields: ['name', 'super_class.name'],
    limit: 500,
  });
  const extensions = children.records.map((r) => ({
    name: String(r['name']),
    parent: String(r['super_class.name']),
    nameAloneDenied: isDenylisted(String(r['name'])),
  }));

  // 3. Password field types.
  const pw = await listRecords(client, 'sys_dictionary', {
    query: 'internal_type=password^ORinternal_type=password2^ORDERBYname',
    fields: ['name', 'element', 'internal_type'],
    limit: 50,
  });
  const userPw = [...(await classifier.passwordFields('sys_user'))];

  log.info('pdi-classify ok', {
    classified: out,
    denyExtensions: extensions,
    passwordFieldSample: pw.records,
    sysUserPasswordFields: userPw,
    cachedParents: classifier.cacheSize,
  });
  return 0;
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    if (err instanceof SnError) {
      log.error('pdi-classify failed', { code: err.code, message: err.message, hint: err.hint });
    } else {
      log.error('pdi-classify crashed', { err });
    }
    process.exitCode = 1;
  },
);
