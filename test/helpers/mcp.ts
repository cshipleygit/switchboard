/**
 * In-process MCP client/server harness (SPEC §15.2): the real server factory served by
 * `serveStdio` over a linked in-memory transport pair, and the SDK's own client.
 */
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import type { LoadedConfig } from '../../src/config/load.js';
import { validateConfig } from '../../src/config/load.js';
import { createLogger, type Logger } from '../../src/logging/logger.js';
import {
  buildRegistry,
  createServerFactory,
  type Registry,
} from '../../src/server/create-server.js';
import type { ToolDefinition } from '../../src/server/define-tool.js';
import { discoverRoles } from '../../src/server/roles.js';
import { createRuntime, type ClientFactory, type ServerRuntime } from '../../src/server/runtime.js';
import { startStdio } from '../../src/server/stdio.js';
import { ALL_TOOLS } from '../../src/tools/index.js';

export function loadedFrom(input: unknown, readOnly = false): LoadedConfig {
  return {
    config: validateConfig(input, 'file'),
    source: { kind: 'file', path: '/synthetic/config.json' },
    readOnly,
    warnings: [],
  };
}

export interface LogCapture {
  readonly logger: Logger;
  readonly lines: string[];
  records(): Record<string, unknown>[];
}

export function captureLogger(level: 'debug' | 'info' = 'info'): LogCapture {
  const lines: string[] = [];
  const logger = createLogger({ level, stream: { write: (l: string) => lines.push(l) } });
  return {
    logger,
    lines,
    records: () => lines.map((l) => JSON.parse(l) as Record<string, unknown>),
  };
}

export type ElicitHandler = (params: Record<string, unknown>) => Promise<Record<string, unknown>>;

export interface HarnessOptions {
  readonly config: unknown;
  readonly readOnly?: boolean;
  readonly tools?: readonly ToolDefinition[];
  readonly clientFactory?: ClientFactory;
  readonly era?: 'modern' | 'legacy';
  /** Declares the elicitation capability and answers `elicitation/create` with this. */
  readonly elicit?: ElicitHandler;
  readonly allowProductionElevated?: boolean;
  readonly roleBudgetMs?: number;
}

export interface Harness {
  readonly client: Client;
  readonly runtime: ServerRuntime;
  readonly registry: Registry;
  readonly log: LogCapture;
  close(): Promise<void>;
}

const noClient: ClientFactory = () => Promise.reject(new Error('no client in this test'));

export async function startHarness(options: HarnessOptions): Promise<Harness> {
  const log = captureLogger();
  const runtime = createRuntime({
    loaded: loadedFrom(options.config, options.readOnly),
    logger: log.logger,
    clientFactory: options.clientFactory ?? noClient,
    allowProductionElevated: options.allowProductionElevated ?? false,
  });
  await discoverRoles(runtime, { budgetMs: options.roleBudgetMs ?? 1000 });
  const registry = buildRegistry(options.tools ?? ALL_TOOLS, runtime);
  runtime.setHiddenTools(registry.hidden);

  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = startStdio(createServerFactory(registry, runtime), {
    logger: log.logger,
    transport: serverSide,
  });
  const client = new Client(
    { name: 'test-client', version: '1.0.0' },
    {
      versionNegotiation: { mode: options.era === 'legacy' ? 'legacy' : 'auto' },
      capabilities: options.elicit === undefined ? {} : { elicitation: { form: {} } },
    },
  );
  if (options.elicit !== undefined) {
    const handler = options.elicit;
    client.setRequestHandler(
      'elicitation/create',
      async (request) => handler(request.params as Record<string, unknown>) as never,
    );
  }
  await client.connect(clientSide);
  return {
    client,
    runtime,
    registry,
    log,
    close: async () => {
      await client.close();
      await handle.close();
    },
  };
}
