/**
 * Builds the MCP server (SPEC §2.5). The registry is computed once at startup: profiles, then
 * tiers, then the role filter; the survivors are registered in name order and the list stays
 * fixed for the life of the process (no `listChanged`).
 *
 * `createServerFactory` returns a factory because `serveStdio` (and later the HTTP handler)
 * asks for a fresh `McpServer` per connection or era.
 */
import {
  CLIENT_CAPABILITIES_META_KEY,
  McpServer,
  inputRequired,
  type ElicitInputParams,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { CONFIRM_INPUT_KEY } from '../permissions/confirm.js';
import { filterTools, type HiddenTool } from '../permissions/profiles.js';
import { traceMetaOf } from '../telemetry/spans.js';
import { VERSION } from '../version.js';
import type { ToolDefinition } from './define-tool.js';
import { executeTool, type CallEnvironment } from './execute.js';
import type { ServerRuntime } from './runtime.js';

export const SERVER_NAME = 'switchboard';

export interface Registry {
  /** Registered tools, sorted by name. */
  readonly visible: readonly ToolDefinition[];
  /** Tools left out and why (for `permissions_describe`), sorted by name. */
  readonly hidden: readonly HiddenTool[];
}

/** Applies the SPEC §2.5 filter. Throws on duplicate tool names (a programming error). */
export function buildRegistry(tools: readonly ToolDefinition[], runtime: ServerRuntime): Registry {
  const seen = new Set<string>();
  for (const t of tools) {
    if (seen.has(t.name)) throw new Error(`duplicate tool name: ${t.name}`);
    seen.add(t.name);
  }
  const roleFilterOn = runtime.config.roleFilter === 'on';
  return filterTools(tools, {
    profiles: runtime.profiles,
    tierStates: runtime.instances.map((i) => i.tierState),
    ...(roleFilterOn ? { roleStates: runtime.instances.map((i) => i.roles) } : {}),
  });
}

/** Whether the client can show a form elicitation for this request. */
export function clientSupportsFormElicitation(caps: unknown): boolean {
  if (typeof caps !== 'object' || caps === null) return false;
  const elicitation = (caps as { elicitation?: unknown }).elicitation;
  if (typeof elicitation !== 'object' || elicitation === null) return false;
  // An empty `elicitation: {}` means form mode (MCP 2025-11-25 backwards compatibility).
  return 'form' in elicitation || !('url' in elicitation);
}

/**
 * The client's declared capabilities: from the request's `_meta` envelope on 2026-07-28, or from
 * `initialize` on a 2025-era connection (SPEC §6.5).
 */
export function declaredCapabilities(ctx: ServerContext, server: McpServer): unknown {
  const envelope = ctx.mcpReq.envelope as Readonly<Record<string, unknown>> | undefined;
  const perRequest = envelope?.[CLIENT_CAPABILITIES_META_KEY];
  if (perRequest !== undefined) return perRequest;
  // Deprecated in favour of the envelope, but still the source of truth on 2025-era connections.
  return server.server.getClientCapabilities();
}

export function callEnvironment(ctx: ServerContext, server: McpServer): CallEnvironment {
  const state = ctx.mcpReq.requestState();
  const traceMeta = traceMetaOf(ctx.mcpReq._meta);
  return {
    signal: ctx.mcpReq.signal,
    ...(traceMeta === undefined ? {} : { traceMeta }),
    clientSupportsElicitation: clientSupportsFormElicitation(declaredCapabilities(ctx, server)),
    ...(typeof state === 'string'
      ? { retry: { requestState: state, response: ctx.mcpReq.inputResponses?.[CONFIRM_INPUT_KEY] } }
      : {}),
  };
}

export function createServerFactory(registry: Registry, runtime: ServerRuntime): () => McpServer {
  return () => {
    const server = new McpServer({ name: SERVER_NAME, title: 'switchboard', version: VERSION });
    for (const def of registry.visible) {
      server.registerTool(
        def.name,
        {
          title: def.title,
          description: def.description,
          inputSchema: def.inputSchema,
          annotations: { ...def.annotations },
        },
        async (args: unknown, ctx: ServerContext) => {
          const outcome = await executeTool(def, args, runtime, callEnvironment(ctx, server));
          if (outcome.kind === 'result') return outcome.result;
          return inputRequired({
            inputRequests: {
              [outcome.inputKey]: inputRequired.elicit({
                mode: 'form',
                message: outcome.message,
                // The confirm form is a fixed, wire-ready schema (permissions/confirm.ts).
                requestedSchema: structuredClone(
                  outcome.requestedSchema,
                ) as ElicitInputParams['requestedSchema'],
              }),
            },
            requestState: outcome.requestState,
          });
        },
      );
    }
    return server;
  };
}
