/**
 * In-memory access-token cache with single-flight refresh (SPEC §4.2).
 *
 * - A token is reused until it is within `refreshSkewMs` (default 60 s) of expiry (halfway
 *   through its lifetime if that is shorter than twice the skew).
 * - Concurrent callers share one refresh; nobody starts a second one while it runs.
 * - After a 401, the token that was rejected is compared with the current one: if a newer token
 *   already exists the caller just retries with it; otherwise one refresh runs for everybody.
 * - 401-triggered refreshes are rate-limited, so a token that ServiceNow keeps rejecting (e.g. a
 *   user without REST access) can't turn every tool call into a new login.
 * - A replaced access token is removed from the redactor's known-secret set, which would
 *   otherwise grow with every refresh. (Bearer headers are scrubbed by pattern regardless.)
 */
import { unregisterSecret } from '../logging/redact.js';

export type RefreshReason = 'initial' | 'expiring' | 'unauthorized';

export interface FetchedToken {
  readonly accessToken: string;
  readonly expiresInSec: number;
}

export interface TokenCacheOptions {
  /** Obtains a new access token. Errors propagate to every caller waiting on this refresh. */
  readonly fetchToken: (reason: RefreshReason) => Promise<FetchedToken>;
  readonly now?: () => number;
  /** Refresh this long before expiry. Default 60 000 ms. */
  readonly refreshSkewMs?: number;
  /** Minimum gap between two 401-triggered refreshes. Default 30 000 ms. */
  readonly minUnauthorizedIntervalMs?: number;
}

interface Cached {
  readonly accessToken: string;
  readonly header: string;
  /** When to refresh proactively: `refreshSkewMs` before expiry, or halfway for short lifetimes. */
  readonly refreshAt: number;
}

export class TokenCache {
  readonly #fetchToken: (reason: RefreshReason) => Promise<FetchedToken>;
  readonly #now: () => number;
  readonly #skewMs: number;
  readonly #minUnauthorizedIntervalMs: number;
  #current: Cached | undefined;
  #inflight: Promise<Cached> | undefined;
  #lastUnauthorizedRefreshAt: number | undefined;

  constructor(options: TokenCacheOptions) {
    this.#fetchToken = options.fetchToken;
    this.#now = options.now ?? Date.now;
    this.#skewMs = options.refreshSkewMs ?? 60_000;
    this.#minUnauthorizedIntervalMs = options.minUnauthorizedIntervalMs ?? 30_000;
  }

  /** The `Authorization` header value (`Bearer …`), refreshing first if needed. */
  async getAuthHeader(): Promise<string> {
    const current = this.#current;
    if (current !== undefined && this.#now() < current.refreshAt) {
      return current.header;
    }
    const cached = await this.#refresh(current === undefined ? 'initial' : 'expiring');
    return cached.header;
  }

  /**
   * Handles a 401 for `rejectedHeader`. Returns true when the caller should retry (a newer token
   * exists or a refresh succeeded), false when no refresh is allowed right now.
   * A failing refresh throws its error.
   */
  async onUnauthorized(rejectedHeader?: string): Promise<boolean> {
    const current = this.#current;
    if (
      current !== undefined &&
      rejectedHeader !== undefined &&
      rejectedHeader !== current.header
    ) {
      return true; // already replaced; retry with the newer token
    }
    if (this.#inflight !== undefined) {
      await this.#inflight;
      return true;
    }
    const now = this.#now();
    if (
      this.#lastUnauthorizedRefreshAt !== undefined &&
      now - this.#lastUnauthorizedRefreshAt < this.#minUnauthorizedIntervalMs
    ) {
      return false;
    }
    this.#lastUnauthorizedRefreshAt = now;
    await this.#refresh('unauthorized');
    return true;
  }

  /** Drops the cached token (e.g. on logout). */
  clear(): void {
    if (this.#current !== undefined) unregisterSecret(this.#current.accessToken);
    this.#current = undefined;
  }

  #refresh(reason: RefreshReason): Promise<Cached> {
    if (this.#inflight !== undefined) return this.#inflight;
    const run = (async () => {
      try {
        // Deferred so that even a synchronous throw happens after `#inflight` is set.
        const token = await Promise.resolve().then(() => this.#fetchToken(reason));
        const lifetimeMs = token.expiresInSec * 1000;
        const next: Cached = {
          accessToken: token.accessToken,
          header: `Bearer ${token.accessToken}`,
          refreshAt: this.#now() + Math.max(lifetimeMs - this.#skewMs, lifetimeMs / 2),
        };
        const previous = this.#current;
        this.#current = next;
        if (previous !== undefined && previous.accessToken !== next.accessToken) {
          unregisterSecret(previous.accessToken);
        }
        return next;
      } finally {
        this.#inflight = undefined;
      }
    })();
    this.#inflight = run;
    return run;
  }
}
