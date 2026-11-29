/**
 * Request guards for the Streamable HTTP transport (SPEC §2.4, §12.6). Pure functions and small
 * classes with no I/O, so every rule can be tested on its own:
 *
 * - bearer tokens: 32 random bytes (base64url); only `sha256:<hex>` is stored; constant-time check
 * - Host: must be exactly the bound `host:port` (DNS-rebinding protection); a loopback bind
 *   also accepts the loopback names and the `http.allowedHosts` values
 * - Origin: absent, or listed in `http.allowedOrigins`
 * - a per-token rate limit (token bucket)
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';

export const DEFAULT_HTTP_HOST = '127.0.0.1';
export const DEFAULT_HTTP_PORT = 8765;
export const DEFAULT_HTTP_PATH = '/mcp';
/** SPEC §2.4: request size limit 1 MiB. */
export const MAX_HTTP_BODY_BYTES = 1024 * 1024;
/** SPEC §2.4: 10 requests/s per token, burst 20. */
export const DEFAULT_RATE_LIMIT: RateLimit = { perSecond: 10, burst: 20 };

const TOKEN_BYTES = 32;
const HASH_PREFIX = 'sha256:';

// ---------------------------------------------------------------------------
// Tokens

export interface NewToken {
  /** The bearer token. Shown once; never stored. */
  readonly token: string;
  /** What the config stores: `sha256:<64 lowercase hex>`. */
  readonly hash: string;
}

export function hashToken(token: string): string {
  return HASH_PREFIX + createHash('sha256').update(token, 'utf8').digest('hex');
}

export function createToken(random: (size: number) => Buffer = randomBytes): NewToken {
  const token = random(TOKEN_BYTES).toString('base64url');
  return { token, hash: hashToken(token) };
}

/** The short id `token list` shows and `token revoke` takes: the first 12 hex characters. */
export function tokenId(hash: string): string {
  return hash.slice(HASH_PREFIX.length, HASH_PREFIX.length + 12);
}

/**
 * The token from an `Authorization: Bearer <token>` header (RFC 6750 §2.1: the scheme is case
 * insensitive; the token uses the b64token alphabet). Anything else yields `undefined`.
 */
export function parseBearer(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  const match = /^Bearer +([A-Za-z0-9\-._~+/]+=*) *$/i.exec(header);
  return match?.[1];
}

/** Checks a presented token against the stored hashes in constant time. */
export class BearerVerifier {
  readonly #digests: readonly Buffer[];

  constructor(hashes: readonly string[]) {
    this.#digests = hashes.map((h) => Buffer.from(h.slice(HASH_PREFIX.length), 'hex'));
  }

  get size(): number {
    return this.#digests.length;
  }

  /** The index of the matching stored hash, or `undefined`. Every hash is compared. */
  verify(token: string): number | undefined {
    const digest = createHash('sha256').update(token, 'utf8').digest();
    let match: number | undefined;
    this.#digests.forEach((stored, index) => {
      // Stored digests are validated as 32 bytes by the config schema, like `digest`.
      if (timingSafeEqual(stored, digest) && match === undefined) match = index;
    });
    return match;
  }
}

// ---------------------------------------------------------------------------
// Host and Origin

/** `localhost`, any 127.0.0.0/8 address, or `::1`. */
export function isLoopbackHost(host: string): boolean {
  const h = unbracket(host).toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  return isIP(h) === 4 && h.startsWith('127.');
}

/** `0.0.0.0`, `::` and friends: they bind every interface, so no single Host value matches. */
export function isWildcardHost(host: string): boolean {
  const h = unbracket(host);
  return h === '0.0.0.0' || h === '::' || h === '::0' || h === '0:0:0:0:0:0:0:0';
}

/** The `Host` header value a client sends for this bind address: IPv6 in brackets. */
export function hostHeaderFor(host: string, port: number): string {
  const h = unbracket(host).toLowerCase();
  return `${isIP(h) === 6 ? `[${h}]` : h}:${String(port)}`;
}

const LOOPBACK_NAMES = ['localhost', '127.0.0.1', '::1'] as const;

/**
 * The Host values accepted for this bind (SPEC §2.4): the exact `host:port`, plus, on a
 * loopback bind only, `localhost`, `127.0.0.1` and `[::1]` with the same port (SPEC 1.7) and the
 * `http.allowedHosts` values, compared exactly (SPEC 1.22). A non-loopback bind never gets the
 * extras; `checkHttpOptions` refuses that combination before anything listens.
 */
export function allowedHostHeaders(
  host: string,
  port: number,
  extra: readonly string[] = [],
): readonly string[] {
  const exact = hostHeaderFor(host, port);
  if (!isLoopbackHost(host)) return [exact];
  return [
    ...new Set([
      exact,
      ...LOOPBACK_NAMES.map((n) => hostHeaderFor(n, port)),
      ...extra.map((h) => h.toLowerCase()),
    ]),
  ];
}

export function hostAllowed(header: string | undefined, allowed: readonly string[]): boolean {
  return header !== undefined && allowed.includes(header.toLowerCase());
}

/**
 * Requests without `Origin` pass (non-browser clients don't send one). A present value must be
 * listed exactly; the default empty list rejects every browser origin, including `null`.
 */
export function originAllowed(origin: string | undefined, allowed: readonly string[]): boolean {
  return origin === undefined || allowed.includes(origin);
}

function unbracket(host: string): string {
  return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
}

// ---------------------------------------------------------------------------
// Rate limit

export interface RateLimit {
  readonly perSecond: number;
  readonly burst: number;
}

export type RateDecision =
  { readonly ok: true } | { readonly ok: false; readonly retryAfterSec: number };

/** A token bucket per key (the token's index). `now` is in milliseconds. */
export class RateLimiter {
  readonly #limit: RateLimit;
  readonly #buckets = new Map<number, { tokens: number; at: number }>();

  constructor(limit: RateLimit = DEFAULT_RATE_LIMIT) {
    this.#limit = limit;
  }

  take(key: number, now: number): RateDecision {
    const { perSecond, burst } = this.#limit;
    const bucket = this.#buckets.get(key) ?? { tokens: burst, at: now };
    const refilled = Math.min(
      burst,
      bucket.tokens + (Math.max(0, now - bucket.at) / 1000) * perSecond,
    );
    if (refilled >= 1) {
      this.#buckets.set(key, { tokens: refilled - 1, at: now });
      return { ok: true };
    }
    this.#buckets.set(key, { tokens: refilled, at: now });
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((1 - refilled) / perSecond)) };
  }
}
