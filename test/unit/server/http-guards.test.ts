import { describe, expect, it } from 'vitest';
import {
  BearerVerifier,
  allowedHostHeaders,
  RateLimiter,
  createToken,
  hashToken,
  hostAllowed,
  hostHeaderFor,
  isLoopbackHost,
  isWildcardHost,
  originAllowed,
  parseBearer,
  tokenId,
} from '../../../src/server/http-guards.js';

describe('tokens', () => {
  it('creates 32 random bytes as base64url and stores only a sha256 hash', () => {
    const t = createToken(() => Buffer.alloc(32, 7));
    expect(t.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(t.hash).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(t.hash).toBe(hashToken(t.token));
    expect(t.hash).not.toContain(t.token);
    expect(tokenId(t.hash)).toBe(t.hash.slice(7, 19));
  });

  it('uses fresh randomness by default', () => {
    expect(createToken().token).not.toBe(createToken().token);
  });

  it('hashes the known SHA-256 vector', () => {
    expect(hashToken('abc')).toBe(
      'sha256:ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});

describe('parseBearer', () => {
  it.each([
    ['Bearer abc-_.~+/=', 'abc-_.~+/='],
    ['bearer abc', 'abc'],
    ['BEARER  abc ', 'abc'],
  ])('reads %j', (header, token) => {
    expect(parseBearer(header)).toBe(token);
  });

  it.each([
    undefined,
    '',
    'Basic abc',
    'Bearer',
    'Bearer ',
    'Bearer a b',
    'Bearer a=b',
    'Bearerabc',
  ])('rejects %j', (header) => {
    expect(parseBearer(header)).toBeUndefined();
  });
});

describe('BearerVerifier', () => {
  const a = createToken(() => Buffer.alloc(32, 1));
  const b = createToken(() => Buffer.alloc(32, 2));

  it('returns the index of the matching hash', () => {
    const v = new BearerVerifier([a.hash, b.hash]);
    expect(v.size).toBe(2);
    expect(v.verify(a.token)).toBe(0);
    expect(v.verify(b.token)).toBe(1);
  });

  it('returns undefined for an unknown token or an empty list', () => {
    expect(new BearerVerifier([a.hash]).verify(b.token)).toBeUndefined();
    expect(new BearerVerifier([]).verify(a.token)).toBeUndefined();
  });

  it('reports the first match when a hash is listed twice', () => {
    expect(new BearerVerifier([a.hash, a.hash]).verify(a.token)).toBe(0);
  });
});

describe('host rules', () => {
  it.each(['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1', '[::1]'])(
    '%s is loopback',
    (h) => {
      expect(isLoopbackHost(h)).toBe(true);
    },
  );

  it.each(['0.0.0.0', '10.0.0.5', '::', 'example.com', '128.0.0.1', '::2'])(
    '%s is not loopback',
    (h) => {
      expect(isLoopbackHost(h)).toBe(false);
    },
  );

  it.each(['0.0.0.0', '::', '[::]', '::0', '0:0:0:0:0:0:0:0'])('%s is a wildcard', (h) => {
    expect(isWildcardHost(h)).toBe(true);
  });

  it('formats the Host value for v4, v6 and names', () => {
    expect(hostHeaderFor('127.0.0.1', 8765)).toBe('127.0.0.1:8765');
    expect(hostHeaderFor('::1', 80)).toBe('[::1]:80');
    expect(hostHeaderFor('[::1]', 80)).toBe('[::1]:80');
    expect(hostHeaderFor('Example.COM', 443)).toBe('example.com:443');
  });

  it('matches the allowed list case-insensitively', () => {
    const allowed = ['127.0.0.1:8765', 'example.com:1'];
    expect(hostAllowed('127.0.0.1:8765', allowed)).toBe(true);
    expect(hostAllowed('EXAMPLE.com:1', allowed)).toBe(true);
    expect(hostAllowed('127.0.0.1', allowed)).toBe(false);
    expect(hostAllowed('evil.example:8765', allowed)).toBe(false);
    expect(hostAllowed(undefined, allowed)).toBe(false);
  });

  it('accepts the loopback names on a loopback bind (SPEC 1.7)', () => {
    const names = ['127.0.0.1:8765', 'localhost:8765', '[::1]:8765'];
    expect(allowedHostHeaders('127.0.0.1', 8765)).toEqual(names);
    expect(allowedHostHeaders('localhost', 8765)).toEqual([
      'localhost:8765',
      '127.0.0.1:8765',
      '[::1]:8765',
    ]);
    expect(allowedHostHeaders('::1', 8765)).toEqual([
      '[::1]:8765',
      'localhost:8765',
      '127.0.0.1:8765',
    ]);
    expect(allowedHostHeaders('127.1.2.3', 80)).toEqual([
      '127.1.2.3:80',
      'localhost:80',
      '127.0.0.1:80',
      '[::1]:80',
    ]);
  });

  it('accepts only the exact host:port on a non-loopback bind', () => {
    expect(allowedHostHeaders('192.0.2.10', 443)).toEqual(['192.0.2.10:443']);
    expect(allowedHostHeaders('MCP.Example.com', 443)).toEqual(['mcp.example.com:443']);
  });
});

describe('originAllowed', () => {
  it('lets requests without Origin through', () => {
    expect(originAllowed(undefined, [])).toBe(true);
  });

  it('rejects every browser origin by default, including null', () => {
    expect(originAllowed('http://127.0.0.1:8765', [])).toBe(false);
    expect(originAllowed('null', [])).toBe(false);
  });

  it('accepts exact matches only', () => {
    const list = ['https://app.example.com'];
    expect(originAllowed('https://app.example.com', list)).toBe(true);
    expect(originAllowed('https://app.example.com:444', list)).toBe(false);
    expect(originAllowed('http://app.example.com', list)).toBe(false);
  });
});

describe('RateLimiter', () => {
  it('allows the burst, then refills at the rate', () => {
    const r = new RateLimiter({ perSecond: 10, burst: 20 });
    for (let i = 0; i < 20; i++) expect(r.take(0, 1000).ok).toBe(true);
    expect(r.take(0, 1000)).toEqual({ ok: false, retryAfterSec: 1 });
    // 100 ms later one token is back.
    expect(r.take(0, 1100).ok).toBe(true);
    expect(r.take(0, 1100).ok).toBe(false);
  });

  it('keeps separate buckets per token and caps the refill at the burst', () => {
    const r = new RateLimiter({ perSecond: 1, burst: 2 });
    expect(r.take(0, 0).ok).toBe(true);
    expect(r.take(0, 0).ok).toBe(true);
    expect(r.take(0, 0).ok).toBe(false);
    expect(r.take(1, 0).ok).toBe(true);
    // A long idle period refills to the burst, not beyond.
    expect(r.take(0, 60_000).ok).toBe(true);
    expect(r.take(0, 60_000).ok).toBe(true);
    expect(r.take(0, 60_000).ok).toBe(false);
  });

  it('computes Retry-After from the rate and ignores a clock going backwards', () => {
    const r = new RateLimiter({ perSecond: 0.25, burst: 1 });
    expect(r.take(0, 10_000).ok).toBe(true);
    expect(r.take(0, 5_000)).toEqual({ ok: false, retryAfterSec: 4 });
  });
});
