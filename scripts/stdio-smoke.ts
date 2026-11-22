/**
 * Local stdio smoke test of the built server (M8). No network: the config has roleFilter "off"
 * and only config-only tools are called.
 *
 *   npm run build && npm run smoke:stdio
 *
 * Spawns `node dist/bin.js` twice through the SDK's stdio client: once negotiating 2026-07-28
 * (server/discover) and once as a 2025-era client (initialize). Lists the tools, calls
 * instance_list and permissions_describe, and checks that stdout carried only protocol messages
 * (any stray write would break the JSON-RPC stream and fail the run).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';

const CONFIG = {
  roleFilter: 'off',
  profiles: ['admin'],
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: { mode: 'basic', username: 'synthetic', password: 'env:SWITCHBOARD_SMOKE_UNUSED' },
    },
  },
};

async function run(era: 'auto' | 'legacy', configPath: string): Promise<void> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['dist/bin.js', 'serve', '--config', configPath, '--log-level', 'warn'],
    stderr: 'pipe',
  });
  const client = new Client(
    { name: 'stdio-smoke', version: '1.0.0' },
    { versionNegotiation: { mode: era } },
  );
  await client.connect(transport);
  const version = client.getNegotiatedProtocolVersion();
  const tools = (await client.listTools()).tools.map((t) => t.name);
  const list = await client.callTool({ name: 'instance_list', arguments: {} });
  const describe = await client.callTool({ name: 'permissions_describe', arguments: {} });
  await client.close();
  if (list.isError === true || describe.isError === true)
    throw new Error(`${era}: a tool call failed`);
  process.stderr.write(
    `${era}: protocol ${String(version)}, tools ${tools.join(', ')}, calls ok\n`,
  );
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'switchboard-smoke-'));
  try {
    const configPath = path.join(dir, 'config.json');
    await writeFile(configPath, JSON.stringify(CONFIG));
    await run('auto', configPath);
    await run('legacy', configPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`stdio smoke failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
