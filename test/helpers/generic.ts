/**
 * A synthetic ServiceNow behind the real MCP server, for tool tests. One MockAgent route
 * answers every GET through a list of handlers; the class hierarchy and the password-field
 * dictionary lookups (used by the classifier) are answered from a small fixture.
 */
import { MockAgent } from 'undici';
import { SnClient } from '../../src/sn/client.js';
import { fakeAuth, MOCK_ORIGIN } from './mock-sn.js';
import { startHarness, type Harness } from './mcp.js';

export interface Reply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
  /** Raw bytes instead of JSON (attachment downloads). */
  readonly raw?: Buffer;
}

export type Handler = (url: URL) => Reply | undefined;

export interface GenericEnvOptions {
  /** Table name → parent table name ('' for a root). Defaults cover the tables the tests use. */
  readonly tables?: Record<string, string>;
  /** Table → its password/password2 field names. */
  readonly passwords?: Record<string, readonly string[]>;
  readonly limits?: Record<string, number>;
  /** Profiles to activate (default: the config default). */
  readonly profiles?: readonly string[];
}

export interface ToolResult {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
  readonly text: string;
}

export interface GenericEnv {
  readonly harness: Harness;
  /** Every GET the server made, in order. */
  readonly requests: URL[];
  /** Adds a handler that is tried before the earlier ones. */
  on(handler: Handler): void;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  /** The error payload of a failed call. */
  error(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

const DEFAULT_TABLES: Record<string, string> = {
  task: '',
  incident: 'task',
  sys_user: '',
  sys_choice: '',
  sys_dictionary: '',
  sys_journal_field: '',
  sys_db_object: '',
  problem: 'task',
  u_plain: '',
};

const JSON_TYPE = { 'content-type': 'application/json;charset=UTF-8' };

export function json(body: unknown, headers: Record<string, string> = {}): Reply {
  return { body, headers };
}

export async function createGenericEnv(options: GenericEnvOptions = {}): Promise<GenericEnv> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const tables = options.tables ?? DEFAULT_TABLES;
  const passwords = options.passwords ?? { sys_user: ['user_password'] };
  const requests: URL[] = [];
  const handlers: Handler[] = [];

  const builtIn: Handler = (url) => {
    const q = url.searchParams.get('sysparm_query') ?? '';
    if (url.pathname === '/api/now/table/sys_db_object') {
      const name = /^name=(.+)$/.exec(q)?.[1];
      if (name !== undefined && name in tables) {
        return json({ result: [{ name, 'super_class.name': tables[name] }] });
      }
      return json({ result: [] });
    }
    if (url.pathname === '/api/now/table/sys_dictionary' && q.includes('internal_type=password')) {
      const chain = /^nameIN([a-z0-9_,]+)\^/.exec(q)?.[1]?.split(',') ?? [];
      const out = chain.flatMap((t) => passwords[t] ?? []);
      return json({ result: out.map((element) => ({ element })) });
    }
    return undefined;
  };

  agent
    .get(MOCK_ORIGIN)
    .intercept({ path: () => true, method: 'GET' })
    .reply((opts) => {
      const url = new URL(opts.path, MOCK_ORIGIN);
      requests.push(url);
      for (const handler of [...handlers].reverse().concat(builtIn)) {
        const reply = handler(url);
        if (reply === undefined) continue;
        const status = reply.status ?? 200;
        if (reply.raw !== undefined) {
          return {
            statusCode: status,
            data: reply.raw,
            responseOptions: { headers: reply.headers ?? {} },
          };
        }
        return {
          statusCode: status,
          data: JSON.stringify(reply.body ?? {}),
          responseOptions: { headers: { ...JSON_TYPE, ...(reply.headers ?? {}) } },
        };
      }
      return { statusCode: 599, data: `unhandled ${url.pathname}${url.search}` };
    })
    .persist();

  const client = new SnClient({
    alias: 'dev',
    origin: MOCK_ORIGIN,
    environment: 'development',
    auth: fakeAuth(),
    timeouts: { readMs: 2000, writeMs: 2000 },
    dispatcher: agent,
    sleep: () => Promise.resolve(),
    random: () => 0.5,
  });

  const harness = await startHarness({
    config: {
      defaultInstance: 'dev',
      ...(options.profiles === undefined ? {} : { profiles: options.profiles }),
      instances: {
        dev: {
          url: MOCK_ORIGIN,
          environment: 'development',
          auth: { mode: 'basic', username: 'synthetic', password: 'env:SYNTHETIC_PW' },
        },
      },
      ...(options.limits === undefined ? {} : { limits: options.limits }),
    },
    clientFactory: () => Promise.resolve(client),
    roleBudgetMs: 200,
  });

  // Startup role discovery made requests of its own; tests only look at what they cause.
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

/** The records a handler served for the matching path, for assertions on requests. */
export function queryOf(url: URL): string {
  return url.searchParams.get('sysparm_query') ?? '';
}
