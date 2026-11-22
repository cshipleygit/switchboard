/**
 * A mocked ServiceNow instance for unit tests: an undici MockAgent with the network disabled,
 * plus an SnClient wired to it. All data is synthetic.
 */
import { MockAgent, type Interceptable } from 'undici';
import type { AuthProvider } from '../../src/auth/provider.js';
import { SnClient, type SnClientOptions } from '../../src/sn/client.js';

export const MOCK_ORIGIN = 'https://example1.service-now.com';
export const MOCK_AUTH_HEADER = 'Basic c3ludGhldGljOnN5bnRoZXRpYw==';

export interface MockSn {
  readonly agent: MockAgent;
  readonly pool: Interceptable;
  /** Delays the client waited for between retries. */
  readonly sleeps: number[];
  client(overrides?: Partial<SnClientOptions>): SnClient;
  close(): Promise<void>;
}

export function fakeAuth(overrides: Partial<AuthProvider> = {}): AuthProvider {
  return {
    mode: 'basic',
    identity: 'shared',
    getAuthHeader: () => Promise.resolve(MOCK_AUTH_HEADER),
    onUnauthorized: () => Promise.resolve(false),
    ...overrides,
  };
}

export function createMockSn(): MockSn {
  const agent = new MockAgent();
  agent.disableNetConnect();
  const pool = agent.get(MOCK_ORIGIN);
  const sleeps: number[] = [];
  return {
    agent,
    pool,
    sleeps,
    client: (overrides = {}) =>
      new SnClient({
        alias: 'dev',
        origin: MOCK_ORIGIN,
        environment: 'development',
        auth: fakeAuth(),
        timeouts: { readMs: 1000, writeMs: 1000 },
        dispatcher: agent,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        random: () => 0.5,
        ...overrides,
      }),
    close: () => agent.close(),
  };
}

/** JSON reply options for MockAgent interceptors. */
export const JSON_HEADERS = { headers: { 'content-type': 'application/json;charset=UTF-8' } };
