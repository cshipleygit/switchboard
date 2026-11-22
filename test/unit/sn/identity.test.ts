import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { SnClient } from '../../../src/sn/client.js';
import { SnError } from '../../../src/sn/errors.js';
import { ROLE_LOOKUP_LIMIT, readCurrentUser, readUserRoles } from '../../../src/sn/identity.js';
import { JSON_HEADERS, createMockSn, fakeAuth, type MockSn } from '../../helpers/mock-sn.js';

const USER_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const isUser = (p: string) => p.startsWith('/api/now/table/sys_user?');
const isRoles = (p: string) => p.startsWith('/api/now/table/sys_user_has_role?');

let sn: MockSn;
let client: SnClient;

beforeEach(() => {
  sn = createMockSn();
  client = sn.client();
});
afterEach(() => sn.close());

async function failure(p: Promise<unknown>): Promise<SnError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SnError) return err;
    throw err;
  }
  throw new Error('expected a failure');
}

describe('readCurrentUser', () => {
  it('sends the server-constant gs.getUserID() query and maps the row', async () => {
    let path = '';
    sn.pool.intercept({ path: isUser, method: 'GET' }).reply((opts) => {
      path = opts.path;
      return {
        statusCode: 200,
        data: {
          result: [{ sys_id: USER_ID, user_name: 'synthetic.user', name: 'Synthetic User' }],
        },
        responseOptions: JSON_HEADERS,
      };
    });
    expect(await readCurrentUser(client)).toEqual({
      sysId: USER_ID,
      userName: 'synthetic.user',
      name: 'Synthetic User',
    });
    const params = new URL(path, 'https://x').searchParams;
    expect(params.get('sysparm_query')).toBe('sys_id=javascript:gs.getUserID()');
    expect(params.get('sysparm_fields')).toBe('sys_id,user_name,name');
  });

  it('tolerates missing name fields', async () => {
    sn.pool
      .intercept({ path: isUser, method: 'GET' })
      .reply(200, { result: [{ sys_id: USER_ID }] }, JSON_HEADERS);
    expect(await readCurrentUser(client)).toEqual({ sysId: USER_ID, userName: '', name: '' });
  });

  it.each([[[]], [[{ sys_id: USER_ID }, { sys_id: USER_ID }]]])(
    'throws NOT_FOUND unless exactly one row (%#)',
    async (rows) => {
      sn.pool.intercept({ path: isUser, method: 'GET' }).reply(200, { result: rows }, JSON_HEADERS);
      expect((await failure(readCurrentUser(client))).code).toBe('NOT_FOUND');
    },
  );

  it('rejects an unexpected response shape', async () => {
    sn.pool.intercept({ path: isUser, method: 'GET' }).reply(200, { result: {} }, JSON_HEADERS);
    expect((await failure(readCurrentUser(client))).code).toBe('SN_UNAVAILABLE');
  });

  it('can refuse to retry a 401 (role discovery)', async () => {
    let refreshes = 0;
    const c = sn.client({
      auth: fakeAuth({
        mode: 'oauth_password',
        onUnauthorized: () => {
          refreshes++;
          return Promise.resolve(true);
        },
      }),
    });
    sn.pool.intercept({ path: isUser, method: 'GET' }).reply(401, {}, JSON_HEADERS);
    expect((await failure(readCurrentUser(c, { retryUnauthorized: false }))).code).toBe(
      'AUTH_FAILED',
    );
    expect(refreshes).toBe(0);
  });

  it('retries a 401 once after a refresh by default', async () => {
    let refreshes = 0;
    const c = sn.client({
      auth: fakeAuth({
        mode: 'oauth_password',
        onUnauthorized: () => {
          refreshes++;
          return Promise.resolve(true);
        },
      }),
    });
    sn.pool.intercept({ path: isUser, method: 'GET' }).reply(401, {}, JSON_HEADERS);
    sn.pool
      .intercept({ path: isUser, method: 'GET' })
      .reply(200, { result: [{ sys_id: USER_ID }] }, JSON_HEADERS);
    expect((await readCurrentUser(c)).sysId).toBe(USER_ID);
    expect(refreshes).toBe(1);
  });
});

describe('readUserRoles', () => {
  it('returns distinct sorted role names for the user', async () => {
    let path = '';
    sn.pool.intercept({ path: isRoles, method: 'GET' }).reply((opts) => {
      path = opts.path;
      return {
        statusCode: 200,
        data: {
          result: [
            { 'role.name': 'itil' },
            { 'role.name': 'approver_user' },
            { 'role.name': 'itil' },
            { 'role.name': '' },
            {},
          ],
        },
        responseOptions: JSON_HEADERS,
      };
    });
    expect(await readUserRoles(client, USER_ID)).toEqual({
      roles: ['approver_user', 'itil'],
      truncated: false,
    });
    const params = new URL(path, 'https://x').searchParams;
    expect(params.get('sysparm_query')).toBe(`user=${USER_ID}^state=active`);
    expect(params.get('sysparm_fields')).toBe('role.name');
    expect(params.get('sysparm_limit')).toBe(String(ROLE_LOOKUP_LIMIT));
  });

  it('flags a full page as truncated', async () => {
    const rows = Array.from({ length: ROLE_LOOKUP_LIMIT }, (_, i) => ({ 'role.name': `r${i}` }));
    sn.pool.intercept({ path: isRoles, method: 'GET' }).reply(200, { result: rows }, JSON_HEADERS);
    expect((await readUserRoles(client, USER_ID, { retryUnauthorized: false })).truncated).toBe(
      true,
    );
  });

  it('validates the user sys_id before building the query', async () => {
    await expect(readUserRoles(client, 'not-a-sys-id^ORactive=true')).rejects.toThrow(/sys_id/);
  });
});
