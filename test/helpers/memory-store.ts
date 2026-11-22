/** In-memory CredentialStore for unit tests. */
import type { CredentialStore } from '../../src/auth/credential-store.js';

export interface MemoryStore extends CredentialStore {
  readonly data: Map<string, string>;
  /** Make the next calls of this kind fail. */
  failing: { get?: boolean; set?: boolean; delete?: boolean };
}

export function memoryStore(initial: Record<string, string> = {}): MemoryStore {
  const data = new Map(Object.entries(initial));
  const store: MemoryStore = {
    kind: 'file',
    data,
    failing: {},
    get: (account) =>
      store.failing.get === true
        ? Promise.reject(new Error('synthetic store read failure'))
        : Promise.resolve(data.get(account) ?? null),
    set: (account, value) => {
      if (store.failing.set === true) {
        return Promise.reject(new Error('synthetic store write failure'));
      }
      data.set(account, value);
      return Promise.resolve();
    },
    delete: (account) =>
      store.failing.delete === true
        ? Promise.reject(new Error('synthetic store delete failure'))
        : Promise.resolve(data.delete(account)),
  };
  return store;
}
