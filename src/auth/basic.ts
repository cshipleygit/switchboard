/**
 * HTTP Basic auth (SPEC §4.1 `basic`). A 401 is final: no retry, to avoid account lockout.
 */
import { registerSecret } from '../logging/redact.js';
import type { AuthProvider } from './provider.js';

export function createBasicAuth(username: string, password: string): AuthProvider {
  if (username === '' || username.includes(':')) {
    // RFC 7617: the user-id cannot contain a colon.
    throw new Error('Basic auth username must be non-empty and must not contain ":"');
  }
  if (password === '') throw new Error('Basic auth password must not be empty');
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  const header = `Basic ${encoded}`;
  // The encoded pair is as sensitive as the password itself.
  registerSecret(password);
  registerSecret(encoded);

  return {
    mode: 'basic',
    identity: 'shared',
    getAuthHeader: () => Promise.resolve(header),
    onUnauthorized: () => Promise.resolve(false),
  };
}
