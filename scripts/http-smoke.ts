/**
 * Local Streamable HTTP smoke test of the built server (M9). No network beyond loopback: the
 * config has roleFilter "off" and only config-only tools are called.
 *
 *   npm run build && npm run smoke:http
 *
 * 1. `switchboard token create` on a temporary config (the token comes back on stdout once).
 * 2. `switchboard serve --transport http --port 0`; the URL is read from the startup log line.
 * 3. The SDK client over HTTP, negotiating 2026-07-28 and again as a 2025-era client: list the
 *    tools, call instance_list and permissions_describe.
 * 4. A request without the token must get 401 with `WWW-Authenticate: Bearer`.
 */
import { spawn, execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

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

async function run(era: 'auto' | 'legacy', url: string, token: string): Promise<void> {
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client(
    { name: 'http-smoke', version: '1.0.0' },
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
    `${era}: protocol ${String(version)}, ${String(tools.length)} tools, calls ok\n`,
  );
}

function waitForUrl(child: ReturnType<typeof spawn>): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = '';
    const timer = setTimeout(() => reject(new Error('server did not start in 15 s')), 15_000);
    child.stderr?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      for (const line of buffer.split('\n')) {
        if (!line.includes('switchboard serving on http')) continue;
        clearTimeout(timer);
        resolve((JSON.parse(line) as { url: string }).url);
        return;
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited early (${String(code)})`)));
  });
}

async function main(): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'switchboard-http-smoke-'));
  const configPath = path.join(dir, 'config.json');
  await writeFile(configPath, JSON.stringify(CONFIG));
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const created = await promisify(execFile)(process.execPath, [
      'dist/bin.js',
      'token',
      'create',
      '--config',
      configPath,
    ]);
    const token = created.stdout.trim();
    child = spawn(
      process.execPath,
      [
        'dist/bin.js',
        'serve',
        '--transport',
        'http',
        '--port',
        '0',
        '--config',
        configPath,
        '--log-level',
        'info',
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] },
    );
    const url = await waitForUrl(child);
    process.stderr.write(`listening at ${url}\n`);

    const denied = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    if (denied.status !== 401 || denied.headers.get('www-authenticate') !== 'Bearer') {
      throw new Error(
        `no-token request got ${String(denied.status)}, expected 401 + WWW-Authenticate`,
      );
    }
    process.stderr.write('no token: 401 with WWW-Authenticate: Bearer\n');

    await run('auto', url, token);
    await run('legacy', url, token);
  } finally {
    child?.kill();
    await rm(dir, { recursive: true, force: true });
  }
}

main().catch((err: unknown) => {
  process.stderr.write(`http smoke failed: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exitCode = 1;
});
