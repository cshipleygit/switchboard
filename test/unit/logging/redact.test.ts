import { afterEach, describe, expect, it } from 'vitest';
import {
  MIN_SUBSTRING_SECRET_LENGTH,
  REDACTED,
  clearKnownSecrets,
  isSensitiveKey,
  redact,
  redactFields,
  redactString,
  registerSecret,
  unregisterSecret,
} from '../../../src/logging/redact.js';

// Synthetic values only.
const SECRET = 'synthetic-secret-Wd93p';

afterEach(() => clearKnownSecrets());

describe('isSensitiveKey', () => {
  it.each([
    // The SPEC §12.2 list
    'authorization',
    'cookie',
    'set-cookie',
    'password',
    'passwd',
    'secret',
    'client_secret',
    'token',
    'access_token',
    'refresh_token',
    'code_verifier',
    'api_key',
    // Case and separator variants
    'Authorization',
    'Set-Cookie',
    'PASSWORD',
    'clientSecret',
    'accessToken',
    'X-Api-Key',
    'Proxy-Authorization',
    'id_token',
    'user_password',
    'password2',
  ])('treats %s as sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    'username',
    'user_name',
    'sys_id',
    'tokenHashes',
    'short_description',
    'cookies_enabled',
    'state',
  ])('treats %s as not sensitive', (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe('redactString', () => {
  it('scrubs Basic and Bearer credentials', () => {
    expect(redactString('Authorization: Basic c3luOnN5bg==')).toBe(
      `Authorization: Basic ${REDACTED}`,
    );
    expect(redactString('bearer abc.def-ghi_~+/=')).toBe(`bearer ${REDACTED}`);
  });

  it('scrubs sensitive key=value pairs and leaves others', () => {
    expect(redactString('grant_type=password&client_secret=abc&password=xyz&username=u')).toBe(
      `grant_type=password&client_secret=${REDACTED}&password=${REDACTED}&username=u`,
    );
    expect(redactString('/oauth_token.do?refresh_token=r1&x=1')).toBe(
      `/oauth_token.do?refresh_token=${REDACTED}&x=1`,
    );
    expect(redactString('sysparm_query=active=true')).toBe('sysparm_query=active=true');
  });

  it('scrubs sensitive "key": "value" fragments in JSON text', () => {
    expect(redactString('{"access_token" : "a\\"b", "expires_in": "1799", "user":"u"}')).toBe(
      `{"access_token" : "${REDACTED}", "expires_in": "1799", "user":"u"}`,
    );
  });

  it('scrubs registered secrets wherever they appear', () => {
    registerSecret(SECRET);
    expect(redactString(`login failed for ${SECRET}!`)).toBe(`login failed for ${REDACTED}!`);
    expect(redactString(SECRET)).toBe(REDACTED);
  });

  it('scrubs the URL-encoded form of a registered secret', () => {
    const s = 'synthetic pw&=/x';
    registerSecret(s);
    expect(redactString(`q=${encodeURIComponent(s)}`)).not.toContain(encodeURIComponent(s));
  });

  it('scrubs a longer secret before a shorter one it contains', () => {
    registerSecret('synthetic-abc');
    registerSecret('synthetic-abc-def');
    expect(redactString('x synthetic-abc-def y')).toBe(`x ${REDACTED} y`);
  });

  it('matches short secrets only as whole strings', () => {
    const short = 'ab1';
    expect(short.length).toBeLessThan(MIN_SUBSTRING_SECRET_LENGTH);
    registerSecret(short);
    expect(redactString(short)).toBe(REDACTED);
    expect(redactString('cab12')).toBe('cab12');
  });

  it('ignores empty secrets and forgets cleared ones', () => {
    registerSecret('');
    expect(redactString('')).toBe('');
    registerSecret(SECRET);
    clearKnownSecrets();
    expect(redactString(SECRET)).toBe(SECRET);
  });

  it('unregisters one secret (and its URL-encoded form) but keeps the others', () => {
    const spaced = 'synthetic token/with space';
    registerSecret(spaced);
    registerSecret(SECRET);
    unregisterSecret(spaced);
    unregisterSecret('');
    expect(redactString(`a ${spaced} b`)).toBe(`a ${spaced} b`);
    expect(redactString(encodeURIComponent(spaced))).toBe(encodeURIComponent(spaced));
    expect(redactString(`x ${SECRET}`)).toBe(`x ${REDACTED}`);
  });
});

describe('redact', () => {
  it('passes primitives through and makes non-JSON values safe', () => {
    expect(redact(1)).toBe(1);
    expect(redact(true)).toBe(true);
    expect(redact(null)).toBeNull();
    expect(redact(undefined)).toBeUndefined();
    expect(redact(10n)).toBe('10');
    expect(redact(() => 1)).toBeUndefined();
    expect(redact(Symbol('s'))).toBeUndefined();
  });

  it('redacts sensitive keys at any depth, and arrays', () => {
    registerSecret(SECRET);
    expect(
      redact({
        headers: { Authorization: 'Basic x', Accept: 'application/json' },
        body: [{ password: 'p', name: 'n' }, SECRET],
        nested: { deeper: { client_secret: { any: 'shape' } } },
      }),
    ).toEqual({
      headers: { Authorization: REDACTED, Accept: 'application/json' },
      body: [{ password: REDACTED, name: 'n' }, REDACTED],
      nested: { deeper: { client_secret: REDACTED } },
    });
  });

  it('keeps error name, message, fields and cause, but not the stack', () => {
    registerSecret(SECRET);
    const cause = new Error(`inner ${SECRET}`);
    const err = Object.assign(new TypeError(`outer token=${SECRET}`, { cause }), {
      code: 'E_SYN',
      password: 'p',
    });
    const out = redact(err) as Record<string, unknown>;
    expect(out).toEqual({
      name: 'TypeError',
      message: `outer token=${REDACTED}`,
      cause: { name: 'Error', message: `inner ${REDACTED}` },
      code: 'E_SYN',
      password: REDACTED,
    });
    expect(JSON.stringify(out)).not.toContain('at ');
  });

  it('drops an own enumerable stack property on plain objects', () => {
    expect(redact({ stack: 'trace', a: 1 })).toEqual({ a: 1 });
  });

  it('converts dates, URLs, binary data, maps, headers and sets', () => {
    expect(redact(new Date('2026-01-02T03:04:05.000Z'))).toBe('2026-01-02T03:04:05.000Z');
    expect(redact(new Date('invalid'))).toBeNull();
    expect(redact(new URL('https://example1.service-now.com/api?access_token=abc&x=1'))).toBe(
      `https://example1.service-now.com/api?access_token=${REDACTED}&x=1`,
    );
    expect(redact(Buffer.from('abcd'))).toBe('[Binary 4 bytes]');
    expect(
      redact(
        new Map<unknown, unknown>([
          ['cookie', 'c'],
          [1, 'one'],
        ]),
      ),
    ).toEqual({ cookie: REDACTED, '1': 'one' });
    expect(redact(new Headers({ authorization: 'Bearer x', accept: 'a' }))).toEqual({
      authorization: REDACTED,
      accept: 'a',
    });
    expect(redact(new Set(['a', 'b']))).toEqual(['a', 'b']);
  });

  it('marks cycles but repeats shared references', () => {
    const shared = { v: 1 };
    const obj: Record<string, unknown> = { a: shared, b: shared };
    obj['self'] = obj;
    expect(redact(obj)).toEqual({ a: { v: 1 }, b: { v: 1 }, self: '[Circular]' });
  });

  it('truncates very deep structures', () => {
    let deep: Record<string, unknown> = { leaf: true };
    for (let i = 0; i < 40; i++) deep = { d: deep };
    expect(JSON.stringify(redact(deep))).toContain('[Truncated]');
  });
});

describe('redactFields', () => {
  it('replaces only the named fields that are present', () => {
    const record = { user_name: 'u', user_password: 'p', u_pin: '1' };
    const out = redactFields(record, ['u_pin', 'u_missing']);
    expect(out).toEqual({ user_name: 'u', user_password: 'p', u_pin: REDACTED });
    expect(out).not.toHaveProperty('u_missing');
    expect(record.u_pin).toBe('1');
  });
});
