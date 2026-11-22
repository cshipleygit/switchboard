import { afterEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import {
  SecretResolver,
  classifySecretString,
  describeSecretRef,
  parseSecretRef,
  resolveAuth,
  resolveMaybeRef,
  type KeychainReader,
} from '../../../src/config/secrets.js';
import { REDACTED, clearKnownSecrets, redactString } from '../../../src/logging/redact.js';

// Synthetic values only.
const SECRET = 'synthetic-secret-Qx81z';
const SECRET2 = 'synthetic-secret-Lm42k';

afterEach(() => clearKnownSecrets());

async function rejection(p: Promise<unknown>): Promise<ConfigError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected a rejection');
}

describe('parseSecretRef / classifySecretString', () => {
  it.each([
    ['env:SN_PASSWORD', { kind: 'env', name: 'SN_PASSWORD' }],
    ['env:_x1', { kind: 'env', name: '_x1' }],
    ['keychain:pdi:password', { kind: 'keychain', account: 'pdi:password' }],
    ['keychain:a.b@c-d_e', { kind: 'keychain', account: 'a.b@c-d_e' }],
  ])('parses %s', (input, expected) => {
    expect(parseSecretRef(input)).toEqual(expected);
    expect(classifySecretString(input)).toBe('ref');
  });

  it.each([
    'env:',
    'env:1A',
    'env:A-B',
    'keychain:',
    'keychain:a b',
    `keychain:${'a'.repeat(129)}`,
  ])('treats %s as malformed', (input) => {
    expect(parseSecretRef(input)).toBeNull();
    expect(classifySecretString(input)).toBe('malformed');
  });

  it.each(['hunter2-synthetic', 'ENV:X', ' env:X', ''])('treats %j as inline', (input) => {
    expect(parseSecretRef(input)).toBeNull();
    expect(classifySecretString(input)).toBe('inline');
  });

  it('describes references by name only', () => {
    expect(describeSecretRef({ kind: 'env', name: 'X' })).toBe('environment variable X');
    expect(describeSecretRef({ kind: 'keychain', account: 'a' })).toBe('keychain account a');
  });
});

describe('SecretResolver', () => {
  it('resolves env references and registers the value for redaction', async () => {
    const r = new SecretResolver({ env: { SYN_PW: SECRET } });
    await expect(r.resolve('env:SYN_PW', 'instances.dev.auth.password')).resolves.toBe(SECRET);
    expect(redactString(`x ${SECRET} y`)).toBe(`x ${REDACTED} y`);
  });

  it('does not register non-sensitive values', async () => {
    const r = new SecretResolver({ env: { SYN_USER: SECRET } });
    await r.resolve('env:SYN_USER', 'p', { sensitive: false });
    expect(redactString(SECRET)).toBe(SECRET);
  });

  it('defaults to process.env', async () => {
    process.env['SWITCHBOARD_TEST_SYN'] = SECRET;
    try {
      await expect(new SecretResolver().resolve('env:SWITCHBOARD_TEST_SYN', 'p')).resolves.toBe(
        SECRET,
      );
    } finally {
      delete process.env['SWITCHBOARD_TEST_SYN'];
    }
  });

  it.each([
    ['unset', {}],
    ['empty', { SYN_PW: '' }],
  ])('fails with CONFIG_SECRET_UNRESOLVED when the variable is %s', async (_n, env) => {
    const e = await rejection(
      new SecretResolver({ env }).resolve('env:SYN_PW', 'instances.dev.auth.password'),
    );
    expect(e.code).toBe('CONFIG_SECRET_UNRESOLVED');
    expect(e.message).toBe(
      'instances.dev.auth.password: environment variable SYN_PW is not set or empty',
    );
    expect(e.issues).toEqual([
      {
        path: 'instances.dev.auth.password',
        message: 'environment variable SYN_PW is not set or empty',
      },
    ]);
  });

  it('rejects something that is not a reference, without echoing it', async () => {
    const e = await rejection(new SecretResolver({ env: {} }).resolve(SECRET, 'a.b'));
    expect(e.code).toBe('CONFIG_INVALID');
    expect(e.message).not.toContain(SECRET);
    expect(JSON.stringify(e.issues)).not.toContain(SECRET);
  });

  it('fails keychain references when no keychain backend exists', async () => {
    const e = await rejection(new SecretResolver({ env: {} }).resolve('keychain:dev:pw', 'p'));
    expect(e.code).toBe('CONFIG_SECRET_UNRESOLVED');
    expect(e.message).toContain('keychain account dev:pw');
  });

  it('reads keychain references through the backend', async () => {
    const keychain: KeychainReader = {
      get: (account) => Promise.resolve(account === 'dev:pw' ? SECRET : null),
    };
    const r = new SecretResolver({ env: {}, keychain });
    await expect(r.resolve('keychain:dev:pw', 'p')).resolves.toBe(SECRET);
    expect(redactString(SECRET)).toBe(REDACTED);
    const e = await rejection(r.resolve('keychain:dev:other', 'p'));
    expect(e.code).toBe('CONFIG_SECRET_UNRESOLVED');
  });
});

describe('resolveMaybeRef', () => {
  it('returns literals unchanged and resolves references without registering them', async () => {
    const r = new SecretResolver({ env: { SYN_USER: 'synthetic.user' } });
    await expect(resolveMaybeRef(r, 'literal.user', 'p')).resolves.toBe('literal.user');
    await expect(resolveMaybeRef(r, 'env:SYN_USER', 'p')).resolves.toBe('synthetic.user');
    expect(redactString('synthetic.user')).toBe('synthetic.user');
  });
});

describe('resolveAuth', () => {
  const env = { U: 'synthetic.user', P: SECRET, C: 'synthetic-client', S: SECRET2 };
  const r = new SecretResolver({ env });

  it('resolves basic', async () => {
    await expect(
      resolveAuth({ mode: 'basic', username: 'env:U', password: 'env:P' }, 'dev', r),
    ).resolves.toEqual({
      mode: 'basic',
      username: 'synthetic.user',
      password: SECRET,
    });
    expect(redactString(SECRET)).toBe(REDACTED);
  });

  it('resolves oauth_password', async () => {
    await expect(
      resolveAuth(
        {
          mode: 'oauth_password',
          clientId: 'env:C',
          clientSecret: 'env:S',
          username: 'lit.user',
          password: 'env:P',
        },
        'dev',
        r,
      ),
    ).resolves.toEqual({
      mode: 'oauth_password',
      clientId: 'synthetic-client',
      clientSecret: SECRET2,
      username: 'lit.user',
      password: SECRET,
    });
  });

  it('resolves oauth_client_credentials', async () => {
    await expect(
      resolveAuth(
        { mode: 'oauth_client_credentials', clientId: 'cid', clientSecret: 'env:S' },
        'dev',
        r,
      ),
    ).resolves.toEqual({
      mode: 'oauth_client_credentials',
      clientId: 'cid',
      clientSecret: SECRET2,
    });
  });

  it('resolves oauth_user with and without a client secret', async () => {
    await expect(
      resolveAuth({ mode: 'oauth_user', clientId: 'env:C', redirectPort: 8766 }, 'dev', r),
    ).resolves.toEqual({
      mode: 'oauth_user',
      clientId: 'synthetic-client',
      redirectPort: 8766,
    });
    await expect(
      resolveAuth(
        { mode: 'oauth_user', clientId: 'c', clientSecret: 'env:S', redirectPort: 9000 },
        'dev',
        r,
      ),
    ).resolves.toEqual({
      mode: 'oauth_user',
      clientId: 'c',
      clientSecret: SECRET2,
      redirectPort: 9000,
    });
  });

  it('names the JSON path of a missing secret', async () => {
    const e = await rejection(
      resolveAuth({ mode: 'basic', username: 'u', password: 'env:MISSING' }, 'pdi', r),
    );
    expect(e.issues[0]?.path).toBe('instances.pdi.auth.password');
  });
});
