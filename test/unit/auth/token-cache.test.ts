import { afterEach, describe, expect, it } from 'vitest';
import { TokenCache, type RefreshReason } from '../../../src/auth/token-cache.js';
import {
  REDACTED,
  clearKnownSecrets,
  redactString,
  registerSecret,
} from '../../../src/logging/redact.js';

afterEach(() => clearKnownSecrets());

/** A controllable fake token source. Tokens are synthetic. */
function harness(lifetimeSec = 1800) {
  let clock = 1_000_000;
  let n = 0;
  const reasons: RefreshReason[] = [];
  const pending: Array<() => void> = [];
  let gate = false;
  const cache = new TokenCache({
    now: () => clock,
    fetchToken: async (reason) => {
      reasons.push(reason);
      if (gate) await new Promise<void>((resolve) => pending.push(resolve));
      n++;
      const accessToken = `synthetic-access-${n}`;
      registerSecret(accessToken);
      return { accessToken, expiresInSec: lifetimeSec };
    },
  });
  return {
    cache,
    reasons,
    advance: (ms: number) => {
      clock += ms;
    },
    hold: () => {
      gate = true;
    },
    release: () => {
      gate = false;
      pending.splice(0).forEach((r) => r());
    },
  };
}

describe('TokenCache', () => {
  it('fetches once, then reuses the token until 60 s before expiry', async () => {
    const h = harness();
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-1');
    h.advance(1800_000 - 60_001);
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-1');
    h.advance(1);
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-2');
    expect(h.reasons).toEqual(['initial', 'expiring']);
  });

  it('refreshes halfway through a lifetime shorter than twice the skew', async () => {
    const h = harness(60);
    await h.cache.getAuthHeader();
    h.advance(29_999);
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-1');
    h.advance(1);
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-2');
  });

  it('shares one refresh between concurrent callers', async () => {
    const h = harness();
    h.hold();
    const all = Promise.all([1, 2, 3, 4, 5].map(() => h.cache.getAuthHeader()));
    await Promise.resolve();
    h.release();
    expect(new Set(await all)).toEqual(new Set(['Bearer synthetic-access-1']));
    expect(h.reasons).toEqual(['initial']);
  });

  it('after a 401: one refresh for many rejected callers', async () => {
    const h = harness();
    const old = await h.cache.getAuthHeader();
    h.hold();
    const retries = Promise.all([1, 2, 3].map(() => h.cache.onUnauthorized(old)));
    await Promise.resolve();
    await Promise.resolve();
    h.release();
    expect(await retries).toEqual([true, true, true]);
    expect(h.reasons).toEqual(['initial', 'unauthorized']);
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-2');
  });

  it('a late 401 for an already replaced token just retries', async () => {
    const h = harness();
    const old = await h.cache.getAuthHeader();
    expect(await h.cache.onUnauthorized(old)).toBe(true);
    expect(await h.cache.onUnauthorized(old)).toBe(true);
    expect(h.reasons).toEqual(['initial', 'unauthorized']);
  });

  it('rate-limits 401-triggered refreshes', async () => {
    const h = harness();
    await h.cache.getAuthHeader();
    expect(await h.cache.onUnauthorized(await h.cache.getAuthHeader())).toBe(true);
    h.advance(29_999);
    expect(await h.cache.onUnauthorized(await h.cache.getAuthHeader())).toBe(false);
    h.advance(1);
    expect(await h.cache.onUnauthorized(await h.cache.getAuthHeader())).toBe(true);
    expect(h.reasons).toEqual(['initial', 'unauthorized', 'unauthorized']);
  });

  it('treats a 401 without a header as a rejection of the current token', async () => {
    const h = harness();
    expect(await h.cache.onUnauthorized()).toBe(true);
    expect(h.reasons).toEqual(['unauthorized']);
  });

  it('propagates a failing refresh to every waiter and recovers on the next call', async () => {
    let fail = true;
    const cache = new TokenCache({
      fetchToken: () => {
        if (fail) throw new Error('synthetic failure');
        return Promise.resolve({ accessToken: 'synthetic-ok-token', expiresInSec: 100 });
      },
    });
    const results = await Promise.allSettled([cache.getAuthHeader(), cache.getAuthHeader()]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'rejected']);
    fail = false;
    expect(await cache.getAuthHeader()).toBe('Bearer synthetic-ok-token');
  });

  it('forgets a replaced token in the redactor, and clear() forgets the current one', async () => {
    const h = harness();
    await h.cache.getAuthHeader();
    expect(redactString('synthetic-access-1')).toBe(REDACTED);
    await h.cache.onUnauthorized('Bearer synthetic-access-1');
    expect(redactString('synthetic-access-1')).toBe('synthetic-access-1');
    expect(redactString('synthetic-access-2')).toBe(REDACTED);
    h.cache.clear();
    expect(redactString('synthetic-access-2')).toBe('synthetic-access-2');
    h.cache.clear(); // idempotent
    expect(await h.cache.getAuthHeader()).toBe('Bearer synthetic-access-3');
    expect(h.reasons.at(-1)).toBe('initial');
  });

  it('keeps the token registered when a refresh returns the same token', async () => {
    const cache = new TokenCache({
      fetchToken: () => {
        registerSecret('synthetic-same-token');
        return Promise.resolve({ accessToken: 'synthetic-same-token', expiresInSec: 100 });
      },
    });
    await cache.getAuthHeader();
    await cache.onUnauthorized('Bearer synthetic-same-token');
    expect(redactString('synthetic-same-token')).toBe(REDACTED);
  });
});
