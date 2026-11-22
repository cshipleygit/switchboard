/**
 * A synthetic ServiceNow behind the real MCP server for the CMDB tool tests: like
 * `createGenericEnv` but it also answers POST, PATCH and DELETE, and records the bodies.
 * It enables the `cmdb_write` tier and the `cmdb` profile. Fixtures are synthetic.
 */
import { MockAgent } from 'undici';
import { SnClient } from '../../src/sn/client.js';
import { fakeAuth, MOCK_ORIGIN } from './mock-sn.js';
import { startHarness, type Harness } from './mcp.js';

export interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface Req {
  readonly method: string;
  readonly url: URL;
  /** The parsed JSON body of a write, or undefined. */
  readonly body: Record<string, unknown> | undefined;
}

export type Handler = (req: Req) => Reply | undefined;

export interface ToolResult {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
  readonly text: string;
}

export interface CmdbEnv {
  readonly harness: Harness;
  /** Every request the server made after startup, in order. */
  readonly requests: Req[];
  /** Adds a handler that is tried before the earlier ones. */
  on(handler: Handler): void;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  error(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

const TABLES: Record<string, string> = {
  cmdb_ci: '',
  cmdb_ci_hardware: 'cmdb_ci',
  cmdb_ci_server: 'cmdb_ci_hardware',
  cmdb_ci_linux_server: 'cmdb_ci_server',
  cmdb_rel_type: '',
  sys_choice: '',
  sys_dictionary: '',
  sys_db_object: '',
};

const JSON_TYPE = { 'content-type': 'application/json;charset=UTF-8' };

export function json(body: unknown, headers: Record<string, string> = {}): Reply {
  return { body, headers };
}

export function queryOf(url: URL): string {
  return url.searchParams.get('sysparm_query') ?? '';
}

export interface CmdbEnvOptions {
  readonly environment?: 'development' | 'production';
  readonly tiers?: readonly string[];
  readonly profiles?: readonly string[];
}

export async function createCmdbEnv(options: CmdbEnvOptions = {}): Promise<CmdbEnv> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const requests: Req[] = [];
  const handlers: Handler[] = [];

  const builtIn: Handler = ({ url }) => {
    const q = queryOf(url);
    if (url.pathname === '/api/now/table/sys_db_object') {
      const name = /^name=(.+)$/.exec(q)?.[1];
      if (name !== undefined && name in TABLES) {
        return json({ result: [{ name, 'super_class.name': TABLES[name] }] });
      }
      return json({ result: [] });
    }
    if (url.pathname === '/api/now/table/sys_dictionary' && q.includes('internal_type=password')) {
      return json({ result: [{ element: 'u_secret' }] });
    }
    return undefined;
  };

  for (const method of ['GET', 'POST', 'PATCH', 'DELETE'] as const) {
    agent
      .get(MOCK_ORIGIN)
      .intercept({ path: () => true, method })
      .reply((opts) => {
        const url = new URL(opts.path, MOCK_ORIGIN);
        const raw =
          opts.body === undefined || opts.body === null
            ? undefined
            : Buffer.from(opts.body as Uint8Array | string).toString('utf8');
        const req: Req = {
          method,
          url,
          body: raw === undefined ? undefined : (JSON.parse(raw) as Record<string, unknown>),
        };
        requests.push(req);
        for (const handler of [...handlers].reverse().concat(builtIn)) {
          const reply = handler(req);
          if (reply === undefined) continue;
          return {
            statusCode: reply.status ?? 200,
            data: JSON.stringify(reply.body ?? {}),
            responseOptions: { headers: { ...JSON_TYPE, ...(reply.headers ?? {}) } },
          };
        }
        return { statusCode: 599, data: `unhandled ${method} ${url.pathname}${url.search}` };
      })
      .persist();
  }

  const client = new SnClient({
    alias: 'dev',
    origin: MOCK_ORIGIN,
    environment: options.environment ?? 'development',
    auth: fakeAuth(),
    timeouts: { readMs: 2000, writeMs: 2000 },
    dispatcher: agent,
    sleep: () => Promise.resolve(),
    random: () => 0.5,
  });

  const harness = await startHarness({
    config: {
      defaultInstance: 'dev',
      profiles: options.profiles ?? ['cmdb'],
      instances: {
        dev: {
          url: MOCK_ORIGIN,
          environment: options.environment ?? 'development',
          tiers: options.tiers ?? ['cmdb_write'],
          ...(options.environment === 'production'
            ? { production: { allowTiers: options.tiers ?? ['cmdb_write'] } }
            : {}),
          auth: { mode: 'basic', username: 'synthetic', password: 'env:SYNTHETIC_PW' },
        },
      },
    },
    clientFactory: () => Promise.resolve(client),
    roleBudgetMs: 200,
  });
  requests.length = 0;

  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const result = await harness.client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ type: string; text?: string }>)
      .map((c) => c.text ?? '')
      .join('\n');
    return {
      isError: result.isError === true,
      data: (result.structuredContent ?? {}) as Record<string, unknown>,
      text,
    };
  }

  return {
    harness,
    requests,
    on: (handler) => {
      handlers.push(handler);
    },
    call,
    error: async (name, args) => {
      const r = await call(name, args);
      if (!r.isError) throw new Error(`${name} did not fail`);
      return r.data['error'] as Record<string, unknown>;
    },
    close: async () => {
      await harness.close();
      await agent.close();
    },
  };
}

/** Writes the env made, ignoring reads. */
export function writesOf(env: CmdbEnv): Req[] {
  return env.requests.filter((r) => r.method !== 'GET');
}

/** Synthetic `discovery_source` choices. */
export function discoverySources(): Handler {
  return ({ url }) => {
    if (url.pathname !== '/api/now/table/sys_choice') return undefined;
    if (!queryOf(url).includes('element=discovery_source')) return undefined;
    return json({
      result: ['ServiceNow', 'ImportSet'].map((v) => ({ label: v, value: v })),
    });
  };
}
