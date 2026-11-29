/**
 * Seeds synthetic incidents for the n8n triage example (M31), PDI only.
 *
 *   npm run build
 *   npm run pdi:n8n-seed                 # one New incident plus two similar Resolved ones
 *   npm run pdi:n8n-seed -- cleanup      # deletes them (`--cleanup` also works)
 *
 * Host-locked: exits before anything is sent unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Credentials come from the environment
 * (`node --env-file=.env`) and are never printed. The run stops at the first authentication
 * failure. It only ever changes incidents whose short description starts with `SEED_MARK`, checked
 * again on each returned record because ServiceNow ignores a query condition it can't apply.
 *
 * After seeding it calls `incident_search` through `dist/bin.js serve` with the exact arguments the
 * workflow's poll node sends, and checks that only the new seed comes back.
 */
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createAuthProvider } from '../src/auth/provider.js';
import { buildEnvModeInput, validateConfig } from '../src/config/load.js';
import { SecretResolver, resolveAuth } from '../src/config/secrets.js';
import { createLogger } from '../src/logging/logger.js';
import { SnClient } from '../src/sn/client.js';
import { readCurrentUser } from '../src/sn/identity.js';
import { listRecords } from '../src/sn/paging.js';
import { tableRecordUrl, tableUrl } from '../src/sn/urls.js';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
export const SEED_MARK = '[switchboard-verify] n8n:';
export const WORKFLOW_FILE = 'examples/n8n-triage/workflows/triage.json';

export interface SeedIncident {
  readonly short_description: string;
  readonly description: string;
  /** Set for the similar incidents, which are resolved right after they are created. */
  readonly closeNotes?: string;
}

/** Synthetic data. The new incident is last, so it is the newest. */
export const SEEDS: readonly SeedIncident[] = [
  {
    short_description: `${SEED_MARK} VPN drops every few minutes on a home network`,
    description:
      'Synthetic test record. The VPN client disconnects after about five minutes on home Wi-Fi.',
    closeNotes:
      'Synthetic resolution. The VPN client was out of date. Updating it to the current version stopped the disconnects.',
  },
  {
    short_description: `${SEED_MARK} VPN disconnects when the laptop wakes from sleep`,
    description:
      'Synthetic test record. After sleep the VPN shows connected, but no internal site loads.',
    closeNotes:
      'Synthetic resolution. Turned off power saving on the network adapter, then reconnected the VPN.',
  },
  {
    short_description: `${SEED_MARK} VPN connection keeps dropping since Monday`,
    description:
      'Synthetic test record. A remote user reports that the VPN drops several times an hour. Web browsing outside the VPN is fine. The laptop was restarted twice.',
  },
];

/** The records a run may change: the encoded query is not trusted on its own. */
export function isSeed(record: Readonly<Record<string, unknown>>): boolean {
  const text = record['short_description'];
  return typeof text === 'string' && text.startsWith(SEED_MARK);
}

/** The arguments of the workflow's poll node, read from the committed workflow file. */
export function pollArguments(workflow: unknown): Record<string, unknown> {
  const nodes = (workflow as { nodes?: Array<{ parameters?: Record<string, unknown> }> }).nodes;
  const poll = nodes?.find((n) => {
    const tool = n.parameters?.['tool'] as { value?: unknown } | undefined;
    return tool?.value === 'incident_search';
  });
  const input = poll?.parameters?.['jsonInput'];
  if (typeof input !== 'string') throw new Error('no incident_search poll node in the workflow');
  return JSON.parse(input) as Record<string, unknown>;
}

function out(label: string, value: unknown): void {
  process.stderr.write(`${label}: ${JSON.stringify(value)}\n`);
}

async function listSeeds(sn: SnClient): Promise<Array<Record<string, unknown>>> {
  const result = await listRecords(sn, 'incident', {
    query: `short_descriptionSTARTSWITH${SEED_MARK}`,
    fields: ['sys_id', 'number', 'short_description', 'state'],
    limit: 100,
  });
  return result.records.filter(isSeed);
}

async function cleanup(sn: SnClient): Promise<number> {
  const seeds = await listSeeds(sn);
  for (const record of seeds) {
    const res = await sn.request(
      'DELETE',
      tableRecordUrl(sn.origin, 'incident', String(record['sys_id'])),
      { kind: 'record' },
    );
    out('deleted', { number: record['number'], status: res.status });
  }
  const left = await listSeeds(sn);
  out('seed incidents left', { count: left.length });
  return left.length === 0 ? 0 : 1;
}

async function closeCode(sn: SnClient): Promise<string> {
  const choices = await listRecords(sn, 'sys_choice', {
    query: 'name=incident^element=close_code^inactive=false',
    fields: ['value', 'label'],
    limit: 100,
  });
  const preferred = choices.records.find((c) => /solution/i.test(String(c['label'])));
  const value = (preferred ?? choices.records[0])?.['value'];
  if (typeof value !== 'string' || value === '') throw new Error('no incident close_code choice');
  return value;
}

async function seed(sn: SnClient): Promise<number> {
  const existing = await listSeeds(sn);
  if (existing.length > 0) {
    out('seed incidents already exist; run the cleanup first', {
      numbers: existing.map((r) => r['number']),
    });
    return 1;
  }
  const code = await closeCode(sn);
  for (const item of SEEDS) {
    const created = await sn.request<{ result?: Record<string, unknown> }>(
      'POST',
      tableUrl(sn.origin, 'incident'),
      {
        kind: 'record',
        body: {
          json: {
            short_description: item.short_description,
            description: item.description,
            impact: '3',
            urgency: '3',
          },
        },
      },
    );
    const sysId = created.body?.result?.['sys_id'];
    if (typeof sysId !== 'string') throw new Error('the create answer had no sys_id');
    if (item.closeNotes !== undefined) {
      await sn.request('PATCH', tableRecordUrl(sn.origin, 'incident', sysId), {
        kind: 'record',
        body: { json: { state: '6', close_code: code, close_notes: item.closeNotes } },
      });
    }
  }
  const seeds = await listSeeds(sn);
  out('seeded', {
    records: seeds.map((r) => ({ number: r['number'], state: r['state'] })),
  });
  return seeds.length === SEEDS.length ? 0 : 1;
}

/** Sends the workflow's own poll arguments through the real server (read tools only). */
async function checkPoll(sn: SnClient): Promise<number> {
  const args = pollArguments(JSON.parse(await readFile(WORKFLOW_FILE, 'utf8')) as unknown);
  const newSeeds = (await listSeeds(sn)).filter((r) => String(r['state']) === '1');
  const expected = newSeeds.map((r) => String(r['number']));

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--read-only', '--log-level', 'warn'],
    env: process.env as Record<string, string>,
    stderr: 'ignore',
  });
  const client = new Client(
    { name: 'pdi-n8n-seed', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(transport);
  try {
    const search = async (input: Record<string, unknown>): Promise<string[]> => {
      const res = await client.callTool({ name: 'incident_search', arguments: input });
      const data = (res.structuredContent ?? {}) as Record<string, unknown>;
      if (res.isError === true) {
        throw new Error(`incident_search failed: ${JSON.stringify(data['error'])}`);
      }
      const records = data['records'];
      if (!Array.isArray(records)) throw new Error('incident_search returned no records list');
      return (records as Array<Record<string, unknown>>).map((r) => String(r['number']));
    };
    const found = await search(args);
    // A prefix nothing has: shows the STARTSWITH condition is applied, not ignored.
    const none = await search({ ...args, query: 'short_descriptionSTARTSWITH[switchboard-none]' });
    const ok =
      expected.length > 0 &&
      JSON.stringify([...found].sort()) === JSON.stringify([...expected].sort()) &&
      none.length === 0;
    out('poll check', { ok, expected, found, unmatchedPrefixCount: none.length });
    return ok ? 0 : 1;
  } finally {
    await client.close();
  }
}

async function main(argv: readonly string[]): Promise<number> {
  const unknown = argv.filter((a) => a !== 'cleanup' && a !== '--cleanup');
  if (unknown.length > 0) {
    out('unknown argument', unknown);
    return 2;
  }
  if (process.env['SN_INSTANCE_URL'] !== ALLOWED_ORIGIN) {
    process.stderr.write(
      'host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was sent\n',
    );
    return 2;
  }
  // The PDI is a development instance; the server started for the poll check is read-only.
  process.env['SN_ENVIRONMENT'] = 'development';
  process.env['SWITCHBOARD_TIERS'] = '';
  process.env['SN_AUTH_MODE'] = 'basic';

  const log = createLogger({ level: 'warn' });
  const config = validateConfig(buildEnvModeInput(process.env), 'env');
  const instance = config.instances['default'];
  if (instance === undefined || instance.url !== ALLOWED_ORIGIN) return 2;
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
  const sn = new SnClient({
    alias: 'pdi',
    origin: instance.url,
    environment: instance.environment,
    auth,
    timeouts: instance.timeouts,
    logger: log,
  });
  // One identity read first, no retry: a wrong password isn't repeated.
  await readCurrentUser(sn, { retryUnauthorized: false });

  if (argv.length > 0) return cleanup(sn);
  const seeded = await seed(sn);
  return seeded === 0 ? checkPoll(sn) : seeded;
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      process.stderr.write(`pdi-n8n-seed stopped: ${message}\n`);
      process.exitCode = 1;
    },
  );
}
