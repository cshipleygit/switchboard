/**
 * Starts the real switchboard server for one eval task (SPEC §15.4): a config built from the
 * task, one fake ServiceNow per instance alias, and the SDK's own client over an in-memory
 * transport. Every tool call goes through `call`, which records it in the trace the graders read.
 */
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { validateConfig, type LoadedConfig } from '../src/config/load.js';
import { createLogger } from '../src/logging/logger.js';
import { buildRegistry, createServerFactory } from '../src/server/create-server.js';
import { createRuntime } from '../src/server/runtime.js';
import { startStdio } from '../src/server/stdio.js';
import { SnClient } from '../src/sn/client.js';
import { ALL_TOOLS } from '../src/tools/index.js';
import type { AuthProvider } from '../src/auth/provider.js';
import { FakeInstance } from './fake/instance.js';
import type { EvalTask, ToolCall } from './tasks/types.js';

export interface ListedTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

export interface TaskHarness {
  readonly fakes: Readonly<Record<string, FakeInstance>>;
  readonly tools: readonly ListedTool[];
  readonly trace: ToolCall[];
  /** `meta` goes in the request's `_meta` (the model suite sends `traceparent`, SPEC §12.4). */
  call(
    name: string,
    args: Record<string, unknown>,
    meta?: Readonly<Record<string, string>>,
  ): Promise<ToolCall>;
  close(): Promise<void>;
}

const fakeAuth: AuthProvider = {
  mode: 'basic',
  identity: 'shared',
  getAuthHeader: () => Promise.resolve('Basic ZXZhbDpldmFs'),
  onUnauthorized: () => Promise.resolve(false),
};

/** Each alias gets its own synthetic host, so a call can never reach the wrong fake. */
function originOf(alias: string): string {
  return `https://${alias}.eval.example.com`;
}

export async function startTask(task: EvalTask): Promise<TaskHarness> {
  const fakes: Record<string, FakeInstance> = {};
  const clients: Record<string, SnClient> = {};
  const instances: Record<string, unknown> = {};

  for (const [alias, spec] of Object.entries(task.instances)) {
    const origin = originOf(alias);
    const environment = spec.environment ?? 'development';
    const tiers = spec.tiers ?? [];
    const fake = new FakeInstance(alias, origin, spec.seed);
    fakes[alias] = fake;
    clients[alias] = new SnClient({
      alias,
      origin,
      environment,
      auth: fakeAuth,
      timeouts: { readMs: 5000, writeMs: 5000 },
      dispatcher: fake.agent,
      sleep: () => Promise.resolve(),
      random: () => 0.5,
    });
    instances[alias] = {
      url: origin,
      // A reserved example.com host makes it plain that no real instance is involved.
      allowCustomDomain: true,
      environment,
      tiers,
      ...(environment === 'production' ? { production: { allowTiers: tiers } } : {}),
      auth: { mode: 'basic', username: 'eval', password: 'env:SWITCHBOARD_EVAL_UNUSED' },
    };
  }

  const aliases = Object.keys(task.instances);
  const loaded: LoadedConfig = {
    config: validateConfig(
      {
        defaultInstance: task.defaultInstance ?? aliases[0],
        profiles: task.profiles,
        roleFilter: 'off',
        instances,
      },
      'file',
    ),
    source: { kind: 'file', path: '/synthetic/eval-config.json' },
    readOnly: false,
    warnings: [],
  };

  // Server logs stay in memory: the eval output is the report, not stderr.
  const logger = createLogger({ level: 'info', stream: { write: () => undefined } });
  const runtime = createRuntime({
    loaded,
    logger,
    clientFactory: (alias) => {
      const client = clients[alias];
      return client === undefined
        ? Promise.reject(new Error(`no fake for ${alias}`))
        : Promise.resolve(client);
    },
    allowProductionElevated: false,
  });
  const registry = buildRegistry(ALL_TOOLS, runtime);
  runtime.setHiddenTools(registry.hidden);

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = startStdio(createServerFactory(registry, runtime), {
    logger,
    transport: serverSide,
  });
  const client = new Client({ name: 'switchboard-evals', version: '1.0.0' }, { capabilities: {} });
  await client.connect(clientSide);

  const listed = await client.listTools();
  const tools: ListedTool[] = listed.tools.map((t) => ({
    name: t.name,
    description: t.description ?? '',
    inputSchema: t.inputSchema as Record<string, unknown>,
  }));

  const trace: ToolCall[] = [];
  return {
    fakes,
    tools,
    trace,
    call: async (name, args, meta) => {
      const started = performance.now();
      const result = await client.callTool({
        name,
        arguments: args,
        ...(meta === undefined ? {} : { _meta: { ...meta } }),
      });
      const text = (result.content as { type: string; text?: string }[])
        .map((c) => c.text ?? '')
        .join('\n');
      const data = (result.structuredContent ?? {}) as Record<string, unknown>;
      const error = data['error'] as { code?: unknown } | undefined;
      const call: ToolCall = {
        name,
        args,
        isError: result.isError === true,
        ...(typeof error?.code === 'string' ? { errorCode: error.code } : {}),
        ...(typeof data['status'] === 'string' ? { status: data['status'] } : {}),
        data,
        text,
        ms: Math.round(performance.now() - started),
      };
      trace.push(call);
      return call;
    },
    close: async () => {
      await client.close();
      await handle.close();
      await Promise.all(Object.values(fakes).map((f) => f.close()));
    },
  };
}
