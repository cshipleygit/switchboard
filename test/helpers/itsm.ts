/**
 * A synthetic ServiceNow behind the real MCP server for the domain tool tests (incident,
 * problem): like `createGenericEnv` but it also answers POST and PATCH, and records the bodies.
 * It enables the `write` tier and the `standard` profile. Fixtures are synthetic.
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

export interface ItsmEnv {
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
  task: '',
  incident: 'task',
  problem: 'task',
  change_request: 'task',
  change_task: 'task',
  sys_user: '',
  sys_user_group: '',
  cmdb_ci: '',
  sys_choice: '',
  sys_dictionary: '',
  sys_journal_field: '',
  sys_db_object: '',
  sys_attachment: '',
};

const JSON_TYPE = { 'content-type': 'application/json;charset=UTF-8' };

export function json(body: unknown, headers: Record<string, string> = {}): Reply {
  return { body, headers };
}

export function queryOf(url: URL): string {
  return url.searchParams.get('sysparm_query') ?? '';
}

export interface ItsmEnvOptions {
  readonly environment?: 'development' | 'production';
  readonly tiers?: readonly string[];
}

export async function createItsmEnv(options: ItsmEnvOptions = {}): Promise<ItsmEnv> {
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

  for (const method of ['GET', 'POST', 'PATCH'] as const) {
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
      profiles: ['standard'],
      instances: {
        dev: {
          url: MOCK_ORIGIN,
          environment: options.environment ?? 'development',
          tiers: options.tiers ?? ['write'],
          ...(options.environment === 'production'
            ? { production: { allowTiers: options.tiers ?? ['write'] } }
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
export function writesOf(env: ItsmEnv): Req[] {
  return env.requests.filter((r) => r.method !== 'GET');
}

const INCIDENT = 'a'.repeat(32);
const PROBLEM = 'c'.repeat(32);
export const IDS = {
  incident: INCIDENT,
  problem: PROBLEM,
  group: 'd'.repeat(32),
  user: 'e'.repeat(32),
};

/** Standard synthetic reads: choices and a couple of references. */
export function standardChoices(): Handler {
  const choices: Record<string, Array<[string, string]>> = {
    'incident.state': [
      ['New', '1'],
      ['In Progress', '2'],
      ['Resolved', '6'],
      ['Closed', '7'],
    ],
    'incident.close_code': [
      ['Solution provided', 'Solution provided'],
      ['Duplicate', 'Duplicate'],
    ],
    'problem.state': [
      ['Open', '101'],
      ['Root Cause Analysis', '104'],
    ],
  };
  return ({ url }) => {
    if (url.pathname !== '/api/now/table/sys_choice') return undefined;
    const m = /name=([a-z_]+)\^element=([a-z_]+)\^/.exec(queryOf(url));
    const rows = choices[`${m?.[1]}.${m?.[2]}`] ?? [];
    return json({ result: rows.map(([label, value]) => ({ label, value })) });
  };
}
