/**
 * stdio transport (SPEC §2.4). `serveStdio` answers `server/discover` (2026-07-28) and falls back
 * to the 2025-era `initialize` handshake, building a fresh `McpServer` from the factory for the
 * connection. stdout carries only protocol messages; logs go to stderr.
 */
import type { McpServer, Transport } from '@modelcontextprotocol/server';
import { serveStdio, type StdioServerHandle } from '@modelcontextprotocol/server/stdio';
import type { Logger } from '../logging/logger.js';

export interface StdioOptions {
  readonly logger: Logger;
  /** Tests pass an in-memory transport. Defaults to the process's stdin/stdout. */
  readonly transport?: Transport;
}

export function startStdio(factory: () => McpServer, options: StdioOptions): StdioServerHandle {
  return serveStdio(factory, {
    ...(options.transport === undefined ? {} : { transport: options.transport }),
    onerror: (error) => options.logger.warn('stdio transport error', { err: error }),
  });
}
