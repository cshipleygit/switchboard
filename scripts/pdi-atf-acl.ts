/**
 * Read-only: the ACLs on `sys_variable_value` and on `sys_atf_step.inputs` (M20), with their
 * conditions and whether a script is set. Host-locked to the owner PDI; GET only.
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { listRecords } from '../src/sn/paging.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const log = createLogger({ level: 'info' });
const s = (v: unknown): string => (typeof v === 'string' ? v : '');

async function main(): Promise<number> {
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) return 2;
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
  const acls = await listRecords(client, 'sys_security_acl', {
    query:
      'nameINsys_atf_test,sys_atf_step,sys_atf_test_suite,sys_atf_test_suite_test,sys_atf_step_config^operation.nameINread,create,write,delete',
    fields: [
      'name',
      'operation.name',
      'active',
      'admin_overrides',
      'condition',
      'script',
      'advanced',
      'type',
      'sys_scope.scope',
      'decision_type',
      'type.name',
    ],
    limit: 50,
  });
  for (const a of acls.records) {
    process.stderr.write(
      `${JSON.stringify({
        name: s(a['name']),
        op: s(a['operation.name']),
        active: s(a['active']),
        adminOverrides: s(a['admin_overrides']),
        advanced: s(a['advanced']),
        scope: s(a['sys_scope.scope']),
        decision: s(a['decision_type']),
        type: s(a['type.name']),
        condition: s(a['condition']).slice(0, 200),
        script: s(a['script']).slice(0, 120),
      })}\n`,
    );
  }
  return 0;
}
async function choices(): Promise<void> {
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) return;
  if (instance.auth.mode === 'oauth_user') return;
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
  const cfg = await listRecords(client, 'sys_atf_step_config', {
    query: 'name=Record Insert',
    fields: ['sys_id'],
    limit: 1,
  });
  const cfgId = s(cfg.records[0]?.['sys_id']);
  const vars = await listRecords(client, 'atf_input_variable', {
    query: `model=${cfgId}^element=assert_type`,
    fields: ['sys_id'],
    limit: 1,
  });
  const varId = s(vars.records[0]?.['sys_id']);
  for (const [label, name] of [
    ['by config sys_id', `var__m_atf_input_variable_${cfgId}`],
    ['by variable sys_id', `var__m_atf_input_variable_${varId}`],
  ]) {
    const ch = await listRecords(client, 'sys_choice', {
      query: `name=${name}^language=en^inactive=false^ORDERBYsequence`,
      fields: ['element', 'value', 'label'],
      limit: 30,
    });
    process.stderr.write(
      `choices ${label}: ${JSON.stringify(ch.records.map((r) => `${s(r['element'])}:${s(r['value'])}=${s(r['label'])}`))}\n`,
    );
  }
}

/** `--values`: the ATF step value ACLs (SPEC §11.5) with their roles and conditions. */
async function valueAcls(): Promise<void> {
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) return;
  if (instance.auth.mode === 'oauth_user') return;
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
  const acls = await listRecords(client, 'sys_security_acl', {
    query: 'name=sys_variable_value^active=true',
    fields: ['sys_id', 'operation.name', 'decision_type', 'admin_overrides', 'condition'],
    limit: 20,
  });
  for (const a of acls.records) {
    const roles = await listRecords(client, 'sys_security_acl_role', {
      query: `sys_security_acl=${s(a['sys_id'])}`,
      fields: ['sys_user_role.name'],
      limit: 20,
    });
    process.stderr.write(
      `${JSON.stringify({
        op: s(a['operation.name']),
        decision: s(a['decision_type']),
        adminOverrides: s(a['admin_overrides']),
        condition: s(a['condition']),
        roles: roles.records.map((r) => s(r['sys_user_role.name'])),
      })}\n`,
    );
  }
}

if (process.argv.includes('--values')) {
  valueAcls().catch((e: unknown) => {
    log.error('failed', { err: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
  });
} else if (process.argv.includes('--choices')) {
  choices().catch((e: unknown) => {
    log.error('failed', { err: e instanceof Error ? e.message : String(e) });
    process.exitCode = 1;
  });
} else
  main().then(
    (c) => {
      process.exitCode = c;
    },
    (e: unknown) => {
      log.error('failed', { err: e instanceof Error ? e.message : String(e) });
      process.exitCode = 1;
    },
  );
