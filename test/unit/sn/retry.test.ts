import { describe, expect, it } from 'vitest';
import {
  DEFAULT_RETRY_POLICY,
  backoffDelayMs,
  classifyNetworkError,
  isTimeout,
  parseRetryAfter,
  shouldRetry,
  type HttpMethod,
} from '../../../src/sn/retry.js';

const err = (code: string) => Object.assign(new Error(code), { code });

describe('classifyNetworkError', () => {
  it.each([
    'ENOTFOUND',
    'EAI_AGAIN',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'UND_ERR_CONNECT_TIMEOUT',
  ])('%s happens before anything is sent', (code) =>
    expect(classifyNetworkError(err(code))).toBe('connect'),
  );

  it.each([
    'ECONNRESET',
    'EPIPE',
    'UND_ERR_SOCKET',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
  ])('%s may have reached the server', (code) =>
    expect(classifyNetworkError(err(code))).toBe('inflight'),
  );

  it.each([
    'CERT_HAS_EXPIRED',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'UND_ERR_INVALID_ARG',
  ])('%s is fatal', (code) => expect(classifyNetworkError(err(code))).toBe('fatal'));

  it('looks through causes and treats unknown errors as in-flight', () => {
    expect(
      classifyNetworkError(new TypeError('fetch failed', { cause: err('ECONNREFUSED') })),
    ).toBe('connect');
    expect(classifyNetworkError(new Error('mystery'))).toBe('inflight');
    expect(classifyNetworkError(null)).toBe('inflight');
  });

  it('recognises AbortSignal.timeout errors', () => {
    expect(isTimeout(new DOMException('t', 'TimeoutError'))).toBe(true);
    expect(isTimeout(new DOMException('a', 'AbortError'))).toBe(false);
    expect(isTimeout(null)).toBe(false);
  });
});

describe('shouldRetry', () => {
  const writes: HttpMethod[] = ['POST', 'PUT', 'PATCH', 'DELETE'];

  it('retries GET on 429/502/503/504 and on every non-fatal network failure', () => {
    for (const status of [429, 502, 503, 504])
      expect(shouldRetry('GET', false, { kind: 'status', status }, 1)).toBe(true);
    for (const status of [400, 401, 403, 404, 409, 500, 501]) {
      expect(shouldRetry('GET', false, { kind: 'status', status }, 1)).toBe(false);
    }
    expect(shouldRetry('GET', false, { kind: 'network', phase: 'connect' }, 1)).toBe(true);
    expect(shouldRetry('GET', false, { kind: 'network', phase: 'inflight' }, 2)).toBe(true);
    expect(shouldRetry('GET', false, { kind: 'network', phase: 'fatal' }, 1)).toBe(false);
  });

  it.each(writes)('retries %s only on 429 or a connection that never opened', (method) => {
    expect(shouldRetry(method, false, { kind: 'status', status: 429 }, 1)).toBe(true);
    expect(shouldRetry(method, false, { kind: 'status', status: 503 }, 1)).toBe(false);
    expect(shouldRetry(method, false, { kind: 'status', status: 502 }, 1)).toBe(false);
    expect(shouldRetry(method, false, { kind: 'network', phase: 'connect' }, 1)).toBe(true);
    expect(shouldRetry(method, false, { kind: 'network', phase: 'inflight' }, 1)).toBe(false);
  });

  it('treats an idempotent POST like GET', () => {
    expect(shouldRetry('POST', true, { kind: 'status', status: 503 }, 1)).toBe(true);
    expect(shouldRetry('POST', true, { kind: 'network', phase: 'inflight' }, 1)).toBe(true);
  });

  it('stops at the attempt limit', () => {
    expect(
      shouldRetry('GET', false, { kind: 'status', status: 503 }, DEFAULT_RETRY_POLICY.maxAttempts),
    ).toBe(false);
    expect(
      shouldRetry('GET', false, { kind: 'status', status: 503 }, 1, {
        ...DEFAULT_RETRY_POLICY,
        maxAttempts: 1,
      }),
    ).toBe(false);
  });
});

describe('Retry-After and backoff', () => {
  const now = Date.parse('2026-11-21T10:00:00Z');

  it('parses seconds and HTTP dates', () => {
    expect(parseRetryAfter('5', now)).toBe(5000);
    expect(parseRetryAfter(' 0 ', now)).toBe(0);
    expect(parseRetryAfter('Sat, 21 Nov 2026 10:00:10 GMT', now)).toBe(10_000);
    expect(parseRetryAfter('Sat, 21 Nov 2026 09:00:00 GMT', now)).toBe(0);
    expect(parseRetryAfter(undefined, now)).toBeUndefined();
    expect(parseRetryAfter('', now)).toBeUndefined();
    expect(parseRetryAfter('soon', now)).toBeUndefined();
  });

  it('honours Retry-After up to 30 s', () => {
    expect(backoffDelayMs(1, 2000)).toBe(2000);
    expect(backoffDelayMs(1, 120_000)).toBe(30_000);
  });

  it('uses exponential backoff with full jitter', () => {
    expect(backoffDelayMs(1, undefined, () => 0.999)).toBe(499);
    expect(backoffDelayMs(2, undefined, () => 0.5)).toBe(500);
    expect(backoffDelayMs(3, undefined, () => 0)).toBe(0);
    expect(backoffDelayMs(3, undefined, () => 0.999)).toBe(1998);
    expect(backoffDelayMs(1, undefined)).toBeLessThan(500);
  });
});
