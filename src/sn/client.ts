/**
 * The ServiceNow HTTP client (SPEC §7). Every ServiceNow call goes through `SnClient.request`.
 *
 * - Only `SnUrl`s built by `sn/urls.ts`, and only for this client's instance.
 * - Timeouts per attempt (reads vs writes), redirects never followed.
 * - Retries per `sn/retry.ts`; a write that may have reached the server is never retried.
 * - One credential refresh after a 401 if the auth mode allows it; Basic auth never retries.
 * - Responses are size-capped; a non-JSON success body means the instance isn't serving the API.
 */
import { getGlobalDispatcher, request, type Dispatcher } from 'undici';
import type { AuthProvider } from '../auth/provider.js';
import type { Environment } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import { redactString } from '../logging/redact.js';
import { VERSION } from '../version.js';
import { HIBERNATION_HINT, SnError, mapHttpError, type EndpointKind } from './errors.js';
import {
  DEFAULT_RETRY_POLICY,
  backoffDelayMs,
  classifyNetworkError,
  isTimeout,
  parseRetryAfter,
  shouldRetry,
  type HttpMethod,
  type NetworkPhase,
  type RetryPolicy,
} from './retry.js';
import { endSnRequestSpan, startSnRequestSpan } from '../telemetry/spans.js';
import { pathTemplate, type SnUrl } from './urls.js';

/** Default cap on a response body. Tools apply their own, smaller result limits afterwards. */
export const DEFAULT_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export interface SnClientOptions {
  readonly alias: string;
  /** The instance origin, e.g. `https://example.service-now.com`. */
  readonly origin: string;
  readonly environment: Environment;
  readonly auth: AuthProvider;
  readonly timeouts: { readonly readMs: number; readonly writeMs: number };
  readonly logger?: Logger;
  /** Defaults to undici's global dispatcher (tests install a `MockAgent` there). */
  readonly dispatcher?: Dispatcher;
  readonly retryPolicy?: RetryPolicy;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly random?: () => number;
  readonly now?: () => number;
  readonly maxResponseBytes?: number;
}

export type RequestBody =
  | { readonly json: unknown }
  | { readonly form: Readonly<Record<string, string>> }
  | { readonly raw: Uint8Array; readonly contentType: string };

export interface SnRequestOptions {
  /** How a 404 is read (SPEC §7.7). Default `collection`. */
  readonly kind?: EndpointKind;
  readonly body?: RequestBody;
  /** Mark a non-GET request as safe to retry (the OAuth token POST). */
  readonly idempotent?: boolean;
  /** `binary` returns the raw bytes (attachment downloads). Default `json`. */
  readonly responseType?: 'json' | 'binary';
  readonly maxBytes?: number;
  /** Send without the Authorization header (OAuth token requests). Default true. */
  readonly authenticate?: boolean;
  /**
   * After a 401, let the auth provider refresh once and retry. Default true. Startup role
   * discovery (SPEC §4.5) passes false so it never retries a 401.
   */
  readonly retryUnauthorized?: boolean;
}

export interface SnResponse<T> {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: T;
  readonly attempts: number;
  readonly durationMs: number;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function flattenHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function tryParseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

class BodyTooLarge extends Error {}

async function readCapped(
  body: AsyncIterable<Buffer> & { destroy?: () => void },
  max: number,
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    total += chunk.length;
    if (total > max) {
      body.destroy?.();
      throw new BodyTooLarge();
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function encodeBody(body: RequestBody | undefined): {
  payload?: Buffer | Uint8Array;
  contentType?: string;
} {
  if (body === undefined) return {};
  if ('json' in body)
    return {
      payload: Buffer.from(JSON.stringify(body.json), 'utf8'),
      contentType: 'application/json',
    };
  if ('form' in body) {
    return {
      payload: Buffer.from(new URLSearchParams(body.form).toString(), 'utf8'),
      contentType: 'application/x-www-form-urlencoded',
    };
  }
  return { payload: body.raw, contentType: body.contentType };
}

export class SnClient {
  readonly alias: string;
  readonly origin: string;
  readonly environment: Environment;
  readonly auth: AuthProvider;
  readonly #options: SnClientOptions;
  readonly #policy: RetryPolicy;
  readonly #sleep: (ms: number) => Promise<void>;
  readonly #random: () => number;
  readonly #now: () => number;

  constructor(options: SnClientOptions) {
    this.alias = options.alias;
    this.origin = options.origin;
    this.environment = options.environment;
    this.auth = options.auth;
    this.#options = options;
    this.#policy = options.retryPolicy ?? DEFAULT_RETRY_POLICY;
    this.#sleep = options.sleep ?? defaultSleep;
    this.#random = options.random ?? Math.random;
    this.#now = options.now ?? Date.now;
  }

  get<T = unknown>(
    url: SnUrl,
    options: Omit<SnRequestOptions, 'body'> = {},
  ): Promise<SnResponse<T>> {
    return this.request<T>('GET', url, options);
  }

  async request<T = unknown>(
    method: HttpMethod,
    url: SnUrl,
    options: SnRequestOptions = {},
  ): Promise<SnResponse<T>> {
    if (url.origin !== this.origin) throw new Error('URL belongs to a different instance');
    const kind = options.kind ?? 'collection';
    const idempotent = options.idempotent === true;
    const timeoutMs =
      method === 'GET' ? this.#options.timeouts.readMs : this.#options.timeouts.writeMs;
    const maxBytes =
      options.maxBytes ?? this.#options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const { payload, contentType } = encodeBody(options.body);
    const started = this.#now();
    let refreshed = false;
    let attempt = 0;

    for (;;) {
      attempt++;
      const headers: Record<string, string> = {
        Accept: options.responseType === 'binary' ? '*/*' : 'application/json',
        'User-Agent': `switchboard/${VERSION}`,
      };
      if (contentType !== undefined) headers['Content-Type'] = contentType;
      let sentAuth: string | undefined;
      if (options.authenticate !== false) {
        sentAuth = await this.auth.getAuthHeader();
        headers['Authorization'] = sentAuth;
      }

      let status: number | undefined;
      let resHeaders: Record<string, string>;
      let buf: Buffer;
      // SPEC §12.4: one span per attempt; the path template only, never the query or a body.
      const span = startSnRequestSpan({
        alias: this.alias,
        method,
        template: pathTemplate(url.pathname),
        host: url.host,
        attempt,
      });
      try {
        const res = await request(url, {
          method,
          headers,
          ...(payload === undefined ? {} : { body: payload }),
          dispatcher: this.#options.dispatcher ?? getGlobalDispatcher(),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = res.statusCode;
        resHeaders = flattenHeaders(res.headers);
        buf = await readCapped(res.body, maxBytes);
      } catch (err) {
        if (err instanceof BodyTooLarge) {
          endSnRequestSpan(span, {
            ...(status === undefined ? {} : { status }),
            errorType: 'body_too_large',
          });
          throw new SnError('RESULT_TOO_LARGE', `The response exceeded ${maxBytes} bytes`, {
            hint: 'Ask for fewer records or fields (limit, fields).',
          });
        }
        const timedOut = isTimeout(err);
        const phase: NetworkPhase = timedOut ? 'inflight' : classifyNetworkError(err);
        endSnRequestSpan(span, { errorType: timedOut ? 'timeout' : phase });
        this.#debug(method, url, { attempt, error: phase, timedOut });
        if (shouldRetry(method, idempotent, { kind: 'network', phase }, attempt, this.#policy)) {
          await this.#sleep(backoffDelayMs(attempt, undefined, this.#random, this.#policy));
          continue;
        }
        throw this.#networkError(method, phase, timedOut, err);
      }
      endSnRequestSpan(span, { status });

      this.#debug(method, url, { attempt, status, durationMs: this.#now() - started });

      if (
        status === 401 &&
        !refreshed &&
        sentAuth !== undefined &&
        options.retryUnauthorized !== false
      ) {
        refreshed = true;
        if (await this.auth.onUnauthorized(sentAuth)) {
          attempt--; // a refreshed credential gets a fresh attempt budget for this try
          continue;
        }
      }
      if (status >= 300 && status < 400) {
        throw new SnError(
          'SN_UNEXPECTED_REDIRECT',
          `ServiceNow answered with a redirect (HTTP ${status})`,
          {
            httpStatus: status,
            hint: HIBERNATION_HINT,
          },
        );
      }
      if (status >= 400) {
        if (shouldRetry(method, idempotent, { kind: 'status', status }, attempt, this.#policy)) {
          const retryAfter = parseRetryAfter(resHeaders['retry-after'], this.#now());
          await this.#sleep(backoffDelayMs(attempt, retryAfter, this.#random, this.#policy));
          continue;
        }
        throw mapHttpError({
          status,
          body: tryParseJson(buf),
          kind,
          perUser: this.auth.identity === 'per-user',
          alias: this.alias,
        });
      }

      const durationMs = this.#now() - started;
      if (options.responseType === 'binary') {
        return { status, headers: resHeaders, body: buf as T, attempts: attempt, durationMs };
      }
      if (status === 204 || buf.length === 0) {
        return { status, headers: resHeaders, body: null as T, attempts: attempt, durationMs };
      }
      const type = resHeaders['content-type'] ?? '';
      const parsed = /\bjson\b/i.test(type) ? tryParseJson(buf) : undefined;
      if (parsed === undefined) {
        throw new SnError('SN_UNAVAILABLE', `Instance ${this.alias} did not return JSON`, {
          httpStatus: status,
          hint: HIBERNATION_HINT,
        });
      }
      return { status, headers: resHeaders, body: parsed as T, attempts: attempt, durationMs };
    }
  }

  #networkError(
    method: HttpMethod,
    phase: NetworkPhase,
    timedOut: boolean,
    cause: unknown,
  ): SnError {
    if (method !== 'GET' && phase === 'inflight') {
      return new SnError(
        'TIMEOUT_UNKNOWN_OUTCOME',
        timedOut
          ? `The ${method} request to ${this.alias} timed out; it may or may not have been applied`
          : `The connection to ${this.alias} dropped during the ${method} request; it may or may not have been applied`,
        {
          hint: 'Look the record up (by number or a distinctive field) before trying again.',
          cause,
        },
      );
    }
    if (phase === 'connect') {
      return new SnError(
        'SN_UNAVAILABLE',
        `Could not connect to instance ${this.alias}; nothing was sent`,
        {
          hint: 'Check the instance URL and network access.',
          cause,
        },
      );
    }
    if (phase === 'fatal') {
      return new SnError('SN_UNAVAILABLE', `Secure connection to instance ${this.alias} failed`, {
        cause,
      });
    }
    return new SnError(
      'SN_UNAVAILABLE',
      timedOut
        ? `Instance ${this.alias} did not answer in time`
        : `The connection to instance ${this.alias} failed`,
      { hint: HIBERNATION_HINT, cause },
    );
  }

  #debug(method: HttpMethod, url: SnUrl, fields: Record<string, unknown>): void {
    const logger = this.#options.logger;
    if (logger === undefined || !logger.isEnabled('debug')) return;
    logger.debug('sn request', {
      instance: this.alias,
      method,
      path: url.pathname,
      query: redactString(url.search),
      ...fields,
    });
  }
}
