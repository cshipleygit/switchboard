/**
 * Read-only metadata probe for M16 (SPEC §8.10, §8.13): how the current update set is stored in
 * `sys_user_preference`, and how `sys_update_xml` rows are named.
 *
 *   npx tsc -p tsconfig.scripts.json && node --env-file=.env build/scripts/pdi-updateset-probe.js
 *
 * Host-locked to the owner PDI. GET requests only, through `SnClient`. Prints preference names,
 * counts, field names and name patterns; never user names or record values. Stops on the first
 * error (no second login attempt).
 */
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { SnError } from '../src/sn/errors.js';
import { listRecords } from '../src/sn/paging.js';
import { statsUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const SYS_ID = /^[0-9a-f]{32}$/;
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

  if (process.argv.includes('--acl')) {
    // Delete ACLs on the update-set tables (who may delete, and whether by condition/script).
    for (const table of ['sys_update_set', 'sys_update_xml', 'sys_update_version']) {
      const acls = await listRecords(client, 'sys_security_acl', {
        query: `name=${table}^ORnameSTARTSWITH${table}.^operation.name=delete`,
        fields: ['sys_id', 'name', 'active', 'admin_overrides', 'advanced', 'condition', 'script'],
        limit: 20,
      });
      const shapes = [];
      for (const a of acls.records) {
        const roles = await listRecords(client, 'sys_security_acl_role', {
          query: `sys_security_acl=${s(a['sys_id'])}`,
          fields: ['sys_user_role.name'],
          limit: 20,
        });
        shapes.push({
          name: s(a['name']),
          active: s(a['active']),
          adminOverrides: s(a['admin_overrides']),
          hasCondition: s(a['condition']) !== '',
          hasScript: s(a['script']).trim() !== '',
          scriptLength: s(a['script']).length,
          roles: roles.records.map((r) => s(r['sys_user_role.name'])),
        });
      }
      out(`delete ACLs ${table}`, shapes);
    }
    // Business rules that might abort a delete of an update set.
    const rules = await listRecords(client, 'sys_script', {
      query: 'collection=sys_update_set^action_delete=true^active=true',
      fields: ['name', 'when', 'advanced'],
      limit: 20,
    });
    out(
      'delete business rules on sys_update_set',
      rules.records.map((r) => [s(r['name']), s(r['when'])]),
    );
    return 0;
  }

  // 1. Preference names that look update-set or app related, with counts.
  const grouped = await client.get<{ result?: unknown }>(
    statsUrl(client.origin, 'sys_user_preference', {
      sysparm_query:
        'nameLIKEupdate_set^ORnameLIKEupdateset^ORnameLIKEupdateSet^ORnameLIKEcurrent_app^ORnameSTARTSWITHapps.',
      sysparm_count: true,
      sysparm_group_by: 'name',
    }),
  );
  const groups = Array.isArray(grouped.body?.result) ? (grouped.body.result as unknown[]) : [];
  const names = groups.map((g) => {
    const o = g as { stats?: { count?: string }; groupby_fields?: Array<{ value?: string }> };
    const name = s(o.groupby_fields?.[0]?.value);
    return { name: name.replace(/[0-9a-f]{32}/g, '<sys_id>'), count: o.stats?.count };
  });
  const collapsed = new Map<string, number>();
  for (const n of names) collapsed.set(n.name, (collapsed.get(n.name) ?? 0) + Number(n.count ?? 0));
  out('preference names (sys_ids collapsed)', Object.fromEntries(collapsed));

  // 2. Value shapes for the likely names (sys_id or not; does the set exist; is it default).
  for (const query of [
    'name=sys_update_set',
    'nameSTARTSWITHupdateSetForScope',
    'name=apps.current_app',
  ]) {
    const rows = await listRecords(client, 'sys_user_preference', {
      query,
      fields: ['name', 'value', 'user', 'type', 'system'],
      limit: 50,
    });
    const shapes = rows.records.map((r) => ({
      nameSuffixIsSysId: SYS_ID.test(s(r['name']).slice(-32)),
      valueIsSysId: SYS_ID.test(s(r['value'])),
      hasUser: SYS_ID.test(s(r['user'])),
      type: s(r['type']),
      system: s(r['system']),
    }));
    out(`prefs ${query}`, { count: rows.records.length, sample: shapes.slice(0, 5) });
    // Does each value point at a sys_update_set row (and at which scope)?
    const values = [
      ...new Set(rows.records.map((r) => s(r['value'])).filter((v) => SYS_ID.test(v))),
    ];
    if (values.length > 0 && query !== 'name=apps.current_app') {
      const sets = await listRecords(client, 'sys_update_set', {
        query: `sys_idIN${values.slice(0, 40).join(',')}`,
        fields: ['sys_id', 'is_default', 'state', 'application'],
        limit: 50,
      });
      // For updateSetForScope<id>, is <id> the set's application?
      const setApp = new Map(sets.records.map((r) => [s(r['sys_id']), s(r['application'])]));
      const scopeMatches = rows.records.filter((r) => {
        const suffix = s(r['name']).slice(-32);
        return setApp.get(s(r['value'])) === suffix;
      }).length;
      out(`  -> update sets for ${query}`, {
        found: sets.records.length,
        of: Math.min(values.length, 40),
        defaults: sets.records.filter((r) => r['is_default'] === 'true').length,
        states: [...new Set(sets.records.map((r) => s(r['state'])))],
        nameSuffixEqualsSetApplication: scopeMatches,
      });
    }
    if (values.length > 0 && query === 'name=apps.current_app') {
      const scopes = await listRecords(client, 'sys_scope', {
        query: `sys_idIN${values.slice(0, 40).join(',')}`,
        fields: ['sys_id', 'scope'],
        limit: 50,
      });
      out('  -> apps.current_app values that are sys_scope rows', {
        found: scopes.records.length,
        of: Math.min(values.length, 40),
      });
    }
  }

  // 3. The integration user's own preference rows of these kinds (names only).
  const mine = await listRecords(client, 'sys_user_preference', {
    query: 'user=javascript:gs.getUserID()^nameLIKEupdate^ORnameLIKEcurrent_app',
    fields: ['name'],
    limit: 50,
  });
  out(
    'integration user prefs',
    mine.records.map((r) => s(r['name']).replace(/[0-9a-f]{32}/g, '<sys_id>')),
  );

  // 4. The global scope's sys_id (for updateSetForScope names).
  const global = await listRecords(client, 'sys_scope', {
    query: 'scope=global',
    fields: ['sys_id', 'scope'],
    limit: 2,
  });
  out('global scope', {
    found: global.records.length,
    sysIdIsGlobal: s(global.records[0]?.['sys_id']) === 'global',
  });

  // 5. Fields of the tables involved.
  for (const table of ['sys_user_preference', 'sys_update_set', 'sys_update_xml']) {
    const dict = await listRecords(client, 'sys_dictionary', {
      query: `name=${table}^elementISNOTEMPTY`,
      fields: ['element', 'internal_type', 'reference'],
      limit: 200,
    });
    out(
      `fields ${table}`,
      dict.records
        .map(
          (r) =>
            `${s(r['element'])}:${s(r['internal_type'])}${s(r['reference']) ? `>${s(r['reference'])}` : ''}`,
        )
        .sort(),
    );
  }
  const states = await listRecords(client, 'sys_choice', {
    query: 'name=sys_update_set^element=state^inactive=false',
    fields: ['value', 'label'],
    limit: 20,
  });
  out(
    'sys_update_set state choices',
    states.records.map((r) => `${s(r['value'])}=${s(r['label'])}`),
  );

  // 6. sys_update_xml naming: for rows from record tables, is name `<table>_<sys_id>`?
  for (const table of [
    'sys_script_include',
    'sys_script',
    'sys_atf_test',
    'sys_properties',
    'sys_ui_action',
  ]) {
    const rows = await listRecords(client, 'sys_update_xml', {
      query: `nameSTARTSWITH${table}_^ORDERBYDESCsys_updated_on`,
      fields: ['name', 'type', 'target_name', 'action', 'update_set', 'application'],
      limit: 20,
    });
    const re = new RegExp(`^${table}_[0-9a-f]{32}$`);
    out(`sys_update_xml ${table}_*`, {
      count: rows.records.length,
      nameIsTableUnderscoreSysId: rows.records.filter((r) => re.test(s(r['name']))).length,
      types: [...new Set(rows.records.map((r) => s(r['type'])))],
      actions: [...new Set(rows.records.map((r) => s(r['action'])))],
      updateSetIsSysId: rows.records.filter((r) => SYS_ID.test(s(r['update_set']))).length,
    });
  }
  // Does the sys_id in the name match a real row of that table?
  const sample = await listRecords(client, 'sys_update_xml', {
    query: 'nameSTARTSWITHsys_script_include_^ORDERBYDESCsys_updated_on',
    fields: ['name'],
    limit: 5,
  });
  const ids = sample.records.map((r) => s(r['name']).slice(-32)).filter((v) => SYS_ID.test(v));
  if (ids.length > 0) {
    const found = await listRecords(client, 'sys_script_include', {
      query: `sys_idIN${ids.join(',')}`,
      fields: ['sys_id'],
      limit: 10,
    });
    out('name suffix = record sys_id', { checked: ids.length, found: found.records.length });
  }
  // Default update sets.
  const defaults = await listRecords(client, 'sys_update_set', {
    query: 'is_default=true',
    fields: ['sys_id', 'state', 'application'],
    limit: 50,
  });
  out('default update sets', {
    count: defaults.records.length,
    applications: new Set(defaults.records.map((r) => s(r['application']))).size,
    states: [...new Set(defaults.records.map((r) => s(r['state'])))],
  });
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
