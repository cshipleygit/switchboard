/**
 * Streamable HTTP transport (SPEC §2.4, §12.6).
 *
 * The SDK's `createMcpHandler` serves 2026-07-28 statelessly and falls back to stateless
 * serving for 2025-era clients (no session IDs either way); `toNodeHandler` adapts it to
 * `node:http`. In front of it, before any body is read or any JSON-RPC is parsed, every request
 * passes these checks in order:
 *
 *   Host (403; loopback binds also accept the loopback names and `http.allowedHosts`) → Origin (403) → path (404) → bearer token (401) → rate limit (429) → size (413)
 *
 * The SDK enforces the 1 MiB body limit again while it reads a chunked body.
 */
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { toNodeHandler, type NodeIncomingMessageLike } from '@modelcontextprotocol/node';
import { createMcpHandler, type McpServer } from '@modelcontextprotocol/server';
import { ConfigError } from '../config/errors.js';
import type { Logger } from '../logging/logger.js';
import {
  BearerVerifier,
  allowedHostHeaders,
  DEFAULT_RATE_LIMIT,
  MAX_HTTP_BODY_BYTES,
  RateLimiter,
  hostAllowed,
  hostHeaderFor,
  isLoopbackHost,
  isWildcardHost,
  originAllowed,
  parseBearer,
  type RateLimit,
} from './http-guards.js';

export interface HttpTls {
  readonly cert: Buffer;
  readonly key: Buffer;
}

export interface HttpOptions {
  readonly host: string;
  /** 0 picks a free port (tests). */
  readonly port: number;
  readonly path: string;
  readonly tokenHashes: readonly string[];
  readonly allowedOrigins: readonly string[];
  /** SPEC 1.22: extra `host:port` Host values, loopback binds only. Default empty. */
  readonly allowedHosts?: readonly string[];
  readonly allowRemote?: boolean;
  readonly behindProxy?: boolean;
  readonly tls?: HttpTls;
  readonly logger: Logger;
  readonly rateLimit?: RateLimit;
  /** Milliseconds; injectable for rate-limit tests. */
  readonly now?: () => number;
}

export interface HttpHandle {
  /** e.g. `http://127.0.0.1:8765/mcp`. */
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * The SPEC §2.4 bind rules, checked before anything listens. Returns warnings to log.
 * Throws `CONFIG_INVALID` naming the flag to change.
 */
export function checkHttpOptions(options: Omit<HttpOptions, 'logger'>): string[] {
  const fail = (message: string): never => {
    throw new ConfigError('CONFIG_INVALID', message);
  };
  if (!/^\/[A-Za-z0-9\-._~/]*$/.test(options.path)) {
    fail('--path must start with / and contain only URL path characters (no query)');
  }
  if (!Number.isInteger(options.port) || options.port < 0 || options.port > 65535) {
    fail('--port must be an integer from 0 to 65535');
  }
  if (options.host === '') fail('--host must not be empty');
  if (isWildcardHost(options.host)) {
    fail(
      '--host must be one address, not a wildcard such as 0.0.0.0 or :: (the Host check needs it)',
    );
  }
  if (options.tokenHashes.length === 0) {
    fail('the HTTP transport needs a bearer token: run `switchboard token create` first');
  }
  const warnings: string[] = [];
  if (!isLoopbackHost(options.host)) {
    if ((options.allowedHosts ?? []).length > 0) {
      fail(
        `http.allowedHosts applies to a loopback bind only; --host ${options.host} is not ` +
          'loopback (empty the list or bind 127.0.0.1)',
      );
    }
    if (options.allowRemote !== true) {
      fail(`--host ${options.host} is not a loopback address; binding it needs --allow-remote`);
    }
    if (options.tls === undefined && options.behindProxy !== true) {
      fail('a non-loopback bind needs TLS (--tls-cert and --tls-key) or --behind-proxy');
    }
    warnings.push(
      `listening on non-loopback address ${options.host}: anyone who can reach it and holds a ` +
        'token can use every enabled tool',
    );
  }
  return warnings;
}

type Rejection = 'host' | 'origin' | 'path' | 'auth' | 'rate' | 'size';

const STATUS: Record<Rejection, number> = {
  host: 403,
  origin: 403,
  path: 404,
  auth: 401,
  rate: 429,
  size: 413,
};

const MESSAGE: Record<Rejection, string> = {
  host: 'Forbidden: Host header not allowed',
  origin: 'Forbidden: Origin not allowed',
  path: 'Not found',
  auth: 'Unauthorized: a valid bearer token is required',
  rate: 'Too many requests',
  size: 'Request body too large',
};

function reject(res: ServerResponse, reason: Rejection, extra: Record<string, string> = {}): void {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    error: { code: -32000, message: MESSAGE[reason] },
    id: null,
  });
  // The body may be unread: close the connection rather than drain it.
  res.writeHead(STATUS[reason], {
    'Content-Type': 'application/json',
    'Content-Length': String(Buffer.byteLength(body)),
    Connection: 'close',
    ...extra,
  });
  res.end(body);
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? undefined : value;
}

export async function startHttp(
  factory: () => McpServer,
  options: HttpOptions,
): Promise<HttpHandle> {
  for (const w of checkHttpOptions(options)) options.logger.warn(w);
  const { logger } = options;
  const now = options.now ?? Date.now;
  const verifier = new BearerVerifier(options.tokenHashes);
  const limiter = new RateLimiter(options.rateLimit ?? DEFAULT_RATE_LIMIT);
  const onerror = (error: Error) => logger.warn('http transport error', { err: error });

  const mcp = createMcpHandler(factory, { maxRequestBodySize: MAX_HTTP_BODY_BYTES, onerror });
  const serveMcp = toNodeHandler(mcp, { maxRequestBodySize: MAX_HTTP_BODY_BYTES, onerror });
  let allowedHosts: readonly string[] = [];

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    const refuse = (reason: Rejection, extra?: Record<string, string>) => {
      logger.warn('http request rejected', { status: STATUS[reason], reason });
      reject(res, reason, extra);
    };
    if (!hostAllowed(single(req.headers.host), allowedHosts)) return refuse('host');
    const origin = req.headers.origin;
    if (!originAllowed(origin, options.allowedOrigins)) return refuse('origin');
    const pathname = (req.url ?? '').split('?', 1)[0];
    if (pathname !== options.path) return refuse('path');
    const token = parseBearer(single(req.headers.authorization));
    const key = token === undefined ? undefined : verifier.verify(token);
    if (key === undefined) return refuse('auth', { 'WWW-Authenticate': 'Bearer' });
    const rate = limiter.take(key, now());
    if (!rate.ok) return refuse('rate', { 'Retry-After': String(rate.retryAfterSec) });
    const length = Number(single(req.headers['content-length']) ?? '0');
    if (!Number.isFinite(length) || length > MAX_HTTP_BODY_BYTES) return refuse('size');

    // IncomingMessage types `method` as `string | undefined`; the adapter reads it the same way.
    serveMcp(req as NodeIncomingMessageLike, res).catch((err: unknown) => {
      logger.warn('http request failed', { err });
      if (!res.headersSent) res.writeHead(500).end();
    });
  };

  const server =
    options.tls === undefined
      ? createHttpServer(listener)
      : createHttpsServer({ cert: options.tls.cert, key: options.tls.key }, listener);

  await new Promise<void>((resolve, reject_) => {
    server.once('error', reject_);
    server.listen(options.port, options.host, () => {
      server.off('error', reject_);
      resolve();
    });
  });
  server.on('error', (err) => logger.warn('http server error', { err }));
  const port = (server.address() as AddressInfo).port;
  allowedHosts = allowedHostHeaders(options.host, port, options.allowedHosts);
  const scheme = options.tls === undefined ? 'http' : 'https';

  return {
    url: `${scheme}://${hostHeaderFor(options.host, port)}${options.path}`,
    port,
    close: async () => {
      await mcp.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
