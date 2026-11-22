/**
 * A synthetic ServiceNow behind the real MCP server, for the generic write tools (M11). Like
 * `generic.ts`, but every method goes through the handlers, request bodies are recorded, and
 * the instance's tiers, environment, update-set rule and upload directories can be set.
 */
import { MockAgent } from 'undici';
import type { Interceptable } from 'undici';
import { SnClient } from '../../src/sn/client.js';
import { fakeAuth, MOCK_ORIGIN } from './mock-sn.js';
import { startHarness, type ElicitHandler, type Harness } from './mcp.js';

export interface WriteReply {
  readonly status?: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

export interface SeenRequest {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  /** The request body as sent (JSON text or raw bytes). */
  readonly body: Buffer;
}

export type WriteHandler = (req: SeenRequest) => WriteReply | undefined;

export interface WriteEnvOptions {
  /** Table name → parent table name ('' for a root). */
  readonly tables?: Record<string, string>;
  /** Table → its password/password2 field names. */
  readonly passwords?: Record<string, readonly string[]>;
  readonly environment?: 'development' | 'test' | 'production';
  readonly tiers?: readonly string[];
  readonly productionAllowTiers?: readonly string[];
  readonly allowProductionElevated?: boolean;
  readonly requireNonDefault?: boolean;
  readonly allowedDirs?: readonly string[];
  /** Tool profiles (default: the config default). */
  readonly profiles?: readonly string[];
  readonly elicit?: ElicitHandler;
  /** Interceptors registered before the catch-all (e.g. `replyWithError`). */
  readonly setup?: (pool: Interceptable) => void;
}

export interface ToolResult {
  readonly isError: boolean;
  readonly data: Record<string, unknown>;
}

export interface WriteEnv {
  readonly harness: Harness;
  readonly requests: SeenRequest[];
  /** Requests other than GET. */
  writes(): SeenRequest[];
  on(handler: WriteHandler): void;
  call(name: string, args?: Record<string, unknown>): Promise<ToolResult>;
  error(name: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
  close(): Promise<void>;
}

export const WRITE_TABLES: Record<string, string> = {
  task: '',
  incident: 'task',
  problem: 'task',
  sys_user: '',
  u_plain: '',
  u_child: 'u_plain',
  cmdb: '',
  cmdb_ci: 'cmdb',
  cmdb_ci_server: 'cmdb_ci',
  cmdb_rel_ci: '',
  sys_metadata: '',
  sys_script_include: 'sys_metadata',
  sys_ui_view: 'sys_metadata',
  u_script_child: 'sys_script_include',
  sys_atf_test: 'sys_metadata',
  sys_variable_value: '',
  sys_update_set: '',
  discovery_credentials: '',
  u_cred_child: 'discovery_credentials',
};

const JSON_TYPE = { 'content-type': 'application/json;charset=UTF-8' };

export function reply(body: unknown, status = 200): WriteReply {
  return { body, status };
}

function bodyOf(raw: unknown): Buffer {
  if (raw === undefined || raw === null) return Buffer.alloc(0);
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  if (raw instanceof Uint8Array) return Buffer.from(raw);
  return Buffer.from(String(raw), 'utf8');
}

export async function createWriteEnv(options: WriteEnvOptions = {}): Promise<WriteEnv> {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const tables = options.tables ?? WRITE_TABLES;
  const passwords = options.passwords ?? { sys_user: ['user_password'] };
  const requests: SeenRequest[] = [];
  const handlers: WriteHandler[] = [];

  const builtIn: WriteHandler = ({ method, url }) => {
    if (method !== 'GET') return undefined;
    const q = url.searchParams.get('sysparm_query') ?? '';
    if (url.pathname === '/api/now/table/sys_db_object') {
      const name = /^name=(.+)$/.exec(q)?.[1];
      if (name !== undefined && name in tables) {
        return reply({ result: [{ name, 'super_class.name': tables[name] }] });
      }
      return reply({ result: [] });
    }
    if (url.pathname === '/api/now/table/sys_dictionary' && q.includes('internal_type=password')) {
      const chain = /^nameIN([a-z0-9_,]+)\^/.exec(q)?.[1]?.split(',') ?? [];
      return reply({
        result: chain.flatMap((t) => passwords[t] ?? []).map((element) => ({ element })),
      });
    }
    return undefined;
  };

  const pool = agent.get(MOCK_ORIGIN);
  options.setup?.(pool);
  pool
    .intercept({ path: () => true, method: () => true })
    .reply((opts) => {
      const req: SeenRequest = {
        method: opts.method,
        url: new URL(opts.path, MOCK_ORIGIN),
        headers: Object.fromEntries(
          Object.entries((opts.headers ?? {}) as Record<string, string>).map(([k, v]) => [
            k.toLowerCase(),
            String(v),
          ]),
        ),
        body: bodyOf(opts.body),
      };
      requests.push(req);
      for (const handler of [...handlers].reverse().concat(builtIn)) {
        const r = handler(req);
        if (r === undefined) continue;
        const status = r.status ?? 200;
        if (status === 204) return { statusCode: 204, data: '' };
        return {
          statusCode: status,
          data: JSON.stringify(r.body ?? {}),
          responseOptions: { headers: { ...JSON_TYPE, ...(r.headers ?? {}) } },
        };
      }
      return {
        statusCode: 599,
        data: `unhandled ${opts.method} ${req.url.pathname}${req.url.search}`,
      };
    })
    .persist();

  const environment = options.environment ?? 'development';
  const client = new SnClient({
    alias: 'dev',
    origin: MOCK_ORIGIN,
    environment,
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
          environment,
          auth: { mode: 'basic', username: 'synthetic', password: 'env:SYNTHETIC_PW' },
          tiers: options.tiers ?? ['write'],
          ...(options.productionAllowTiers === undefined
            ? {}
            : { production: { allowTiers: options.productionAllowTiers } }),
          ...(options.requireNonDefault === undefined
            ? {}
            : { updateSet: { requireNonDefault: options.requireNonDefault } }),
        },
      },
      ...(options.allowedDirs === undefined
        ? {}
        : { uploads: { allowedDirs: options.allowedDirs } }),
    },
    clientFactory: () => Promise.resolve(client),
    roleBudgetMs: 200,
    ...(options.elicit === undefined ? {} : { elicit: options.elicit }),
    ...(options.allowProductionElevated === undefined
      ? {}
      : { allowProductionElevated: options.allowProductionElevated }),
  });
  requests.length = 0;

  async function call(name: string, args: Record<string, unknown> = {}): Promise<ToolResult> {
    const result = await harness.client.callTool({ name, arguments: args });
    return {
      isError: result.isError === true,
      data: (result.structuredContent ?? {}) as Record<string, unknown>,
    };
  }

  return {
    harness,
    requests,
    writes: () => requests.filter((r) => r.method !== 'GET'),
    on: (handler) => {
      handlers.push(handler);
    },
    call,
    error: async (name, args) => {
      const r = await call(name, args);
      if (!r.isError) throw new Error(`${name} did not fail: ${JSON.stringify(r.data)}`);
      return r.data['error'] as Record<string, unknown>;
    },
    close: async () => {
      await harness.close();
      await agent.close();
    },
  };
}

/** A non-default current update set, for writes to `sys_metadata` tables. */
export const UPDATE_SET_ID = 'a'.repeat(32);
/** The API identity's sys_user sys_id in these tests. */
export const ME_ID = 'e'.repeat(32);

export interface UpdateSetMockOptions {
  /** Where `sys_update_xml` says the change was recorded (default: the current set). `null`: no row. */
  readonly landIn?: string | null;
  readonly state?: string;
}

/**
 * The current update set (`sys_user_preference` + `sys_update_set`) and where changes land
 * (`sys_update_xml`). Other update sets by sys_id answer as non-default, in progress sets.
 */
export function currentUpdateSet(
  isDefault: boolean,
  name = 'Synthetic work',
  options: UpdateSetMockOptions = {},
): WriteHandler {
  const landIn = options.landIn === undefined ? UPDATE_SET_ID : options.landIn;
  return ({ method, url }) => {
    if (method !== 'GET') return undefined;
    if (url.pathname === '/api/now/table/sys_user_preference') {
      return reply({
        result: [{ sys_id: 'f'.repeat(32), name: 'sys_update_set', value: UPDATE_SET_ID }],
      });
    }
    if (url.pathname === `/api/now/table/sys_update_set/${UPDATE_SET_ID}`) {
      return reply({
        result: {
          sys_id: UPDATE_SET_ID,
          name,
          is_default: String(isDefault),
          state: options.state ?? 'in progress',
          application: 'global',
          'application.name': 'Global',
          'application.scope': 'global',
        },
      });
    }
    const other = /^\/api\/now\/table\/sys_update_set\/([0-9a-f]{32})$/.exec(url.pathname)?.[1];
    if (other !== undefined) {
      return reply({
        result: {
          sys_id: other,
          name: `Set ${other.slice(0, 4)}`,
          is_default: 'false',
          state: 'in progress',
          application: 'global',
          'application.name': 'Global',
          'application.scope': 'global',
        },
      });
    }
    if (url.pathname === '/api/now/table/sys_user') {
      return reply({ result: [{ sys_id: ME_ID, user_name: 'synthetic', name: 'Synthetic' }] });
    }
    if (url.pathname === '/api/now/table/sys_update_xml') {
      return reply({
        result:
          landIn === null
            ? []
            : [
                {
                  name: 'x',
                  action: 'INSERT_OR_UPDATE',
                  update_set: landIn,
                  'update_set.name': landIn === UPDATE_SET_ID ? name : 'Elsewhere',
                },
              ],
      });
    }
    return undefined;
  };
}
