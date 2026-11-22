/**
 * Retry policy (SPEC §7.3). Pure decisions; the client does the waiting.
 *
 * - GET (and requests explicitly marked idempotent, e.g. the OAuth token POST): retried on
 *   network errors, timeouts, 429, 502, 503 and 504.
 * - POST/PUT/PATCH/DELETE: retried only when nothing reached the server: a connection that
 *   never opened, or HTTP 429. Never after a timeout or a dropped connection.
 */

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface RetryPolicy {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly factor: number;
  readonly maxRetryAfterMs: number;
}

export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxAttempts: 3,
  baseDelayMs: 500,
  factor: 2,
  maxRetryAfterMs: 30_000,
};

const RETRYABLE_STATUS = new Set([429, 502, 503, 504]);

/**
 * How a failed attempt ended:
 * - `connect`: the connection never opened (DNS failure, refused, unreachable). Nothing was sent.
 * - `inflight`: the request may have reached the server (reset, socket error, timeout).
 * - `fatal`: retrying can't help (e.g. a TLS certificate error).
 */
export type NetworkPhase = 'connect' | 'inflight' | 'fatal';

const CONNECT_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const FATAL_CODE = /^(?:CERT_|ERR_TLS_|DEPTH_ZERO_|SELF_SIGNED_|UNABLE_TO_)|^UND_ERR_INVALID_ARG$/;

function errorCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string') return code;
  const cause = (err as { cause?: unknown } | null)?.cause;
  return cause === undefined ? undefined : errorCode(cause);
}

/** Classifies an error thrown while sending a request. */
export function classifyNetworkError(err: unknown): NetworkPhase {
  const code = errorCode(err);
  if (code !== undefined && CONNECT_CODES.has(code)) return 'connect';
  if (code !== undefined && FATAL_CODE.test(code)) return 'fatal';
  return 'inflight';
}

/** True for the timeout raised by `AbortSignal.timeout`. */
export function isTimeout(err: unknown): boolean {
  const name = (err as { name?: unknown } | null)?.name;
  return name === 'TimeoutError';
}

export type AttemptOutcome =
  | { readonly kind: 'status'; readonly status: number }
  | { readonly kind: 'network'; readonly phase: NetworkPhase };

/** Whether another attempt is allowed after `attempt` (1-based) ended with `outcome`. */
export function shouldRetry(
  method: HttpMethod,
  idempotent: boolean,
  outcome: AttemptOutcome,
  attempt: number,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): boolean {
  if (attempt >= policy.maxAttempts) return false;
  const safe = method === 'GET' || idempotent;
  if (outcome.kind === 'status') {
    if (outcome.status === 429) return true;
    return safe && RETRYABLE_STATUS.has(outcome.status);
  }
  if (outcome.phase === 'fatal') return false;
  return safe || outcome.phase === 'connect';
}

/** Parses `Retry-After` (seconds or an HTTP date) into milliseconds, or undefined. */
export function parseRetryAfter(value: string | undefined, now: number): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const date = Date.parse(v);
  if (Number.isNaN(date)) return undefined;
  return Math.max(0, date - now);
}

/**
 * Delay before attempt `attempt + 1`: `Retry-After` if given (capped), otherwise exponential
 * backoff with full jitter: random(0, base × factor^(attempt-1)).
 */
export function backoffDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  random: () => number = Math.random,
  policy: RetryPolicy = DEFAULT_RETRY_POLICY,
): number {
  if (retryAfterMs !== undefined) return Math.min(retryAfterMs, policy.maxRetryAfterMs);
  const ceiling = policy.baseDelayMs * policy.factor ** (attempt - 1);
  return Math.floor(random() * ceiling);
}
