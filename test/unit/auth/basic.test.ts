import { afterEach, describe, expect, it } from 'vitest';
import { createBasicAuth } from '../../../src/auth/basic.js';
import { createAuthProvider } from '../../../src/auth/provider.js';
import { MOCK_ORIGIN } from '../../helpers/mock-sn.js';
import { REDACTED, clearKnownSecrets, redactString } from '../../../src/logging/redact.js';

// Synthetic values only.
const USER = 'synthetic.user';
const PASS = 'synthetic-pass-Lw55';
const CTX = {
  alias: 'dev',
  origin: MOCK_ORIGIN,
  environment: 'development',
  timeouts: { readMs: 1000, writeMs: 1000 },
} as const;

afterEach(() => clearKnownSecrets());

describe('createBasicAuth', () => {
  it('builds the Basic header, is shared identity and never asks for a retry', async () => {
    const auth = createBasicAuth(USER, PASS);
    expect(auth.mode).toBe('basic');
    expect(auth.identity).toBe('shared');
    const expected = `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`;
    expect(await auth.getAuthHeader()).toBe(expected);
    expect(await auth.onUnauthorized()).toBe(false);
  });

  it('registers the password and the encoded pair for redaction', async () => {
    const auth = createBasicAuth(USER, PASS);
    const header = await auth.getAuthHeader();
    const encoded = header.slice('Basic '.length);
    expect(redactString(`pw ${PASS}`)).toBe(`pw ${REDACTED}`);
    expect(redactString(`token ${encoded}`)).toBe(`token ${REDACTED}`);
  });

  it.each([
    ['an empty username', '', PASS],
    ['a username with a colon', 'a:b', PASS],
    ['an empty password', USER, ''],
  ])('rejects %s', (_n, u, p) => {
    expect(() => createBasicAuth(u, p)).toThrow();
  });
});

describe('createAuthProvider', () => {
  it('creates Basic auth', async () => {
    const auth = createAuthProvider({ mode: 'basic', username: USER, password: PASS }, CTX);
    expect(auth.mode).toBe('basic');
  });

  it.each([
    {
      mode: 'oauth_password',
      clientId: 'c',
      clientSecret: 's',
      username: 'u',
      password: 'p',
    } as const,
    { mode: 'oauth_client_credentials', clientId: 'c', clientSecret: 's' } as const,
  ])('creates $mode as a shared-identity provider', (auth) => {
    const provider = createAuthProvider(auth, CTX);
    expect(provider.mode).toBe(auth.mode);
    expect(provider.identity).toBe('shared');
  });

  it('creates oauth_user as a per-user provider (SPEC §4.4)', () => {
    const provider = createAuthProvider(
      { mode: 'oauth_user', clientId: 'c', redirectPort: 8766 },
      CTX,
    );
    expect(provider.mode).toBe('oauth_user');
    expect(provider.identity).toBe('per-user');
  });
});
