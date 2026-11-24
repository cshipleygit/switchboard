import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { serializeStoredUserToken } from '../../../src/auth/oauth-user-pkce.js';
import { main, type MainDeps } from '../../../src/cli/main.js';
import { printable } from '../../../src/cli/io.js';
import { credentialsPath, type PathContext } from '../../../src/config/paths.js';
import { createLogger } from '../../../src/logging/logger.js';
import { clearKnownSecrets } from '../../../src/logging/redact.js';
import { VERSION } from '../../../src/version.js';
import { JSON_HEADERS, MOCK_ORIGIN, createMockSn, type MockSn } from '../../helpers/mock-sn.js';

// Synthetic values only.
const CLIENT_ID = 'synthetic-pkce-client';

let sn: MockSn;
let dir: string;
let configPath: string;
let pathContext: PathContext;
let out: string;
let err: string;
let port: number;

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

function get(url: string): Promise<number> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = request(
      { host: u.hostname, port: u.port, path: `${u.pathname}${u.search}`, agent: false },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** Follows an authorize URL to its redirect, the way a browser would after "Allow". */
async function approve(authorizeUrl: string, code = 'synthetic-code-1'): Promise<void> {
  const u = new URL(authorizeUrl);
  const q = new URLSearchParams({ code, state: u.searchParams.get('state') ?? '' });
  await get(`${u.searchParams.get('redirect_uri') ?? ''}?${q.toString()}`);
}

async function writeConfig(auth: Record<string, unknown>): Promise<void> {
  await writeFile(
    configPath,
    JSON.stringify({
      credentialStore: 'file',
      instances: { dev: { url: MOCK_ORIGIN, environment: 'development', auth } },
    }),
  );
}

beforeEach(async () => {
  sn = createMockSn();
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-cli-'));
  configPath = path.join(dir, 'config.json');
  pathContext = {
    platform: process.platform,
    env: { APPDATA: dir, XDG_CONFIG_HOME: dir },
    homedir: dir,
  };
  out = '';
  err = '';
  port = await freePort();
  await writeConfig({ mode: 'oauth_user', clientId: CLIENT_ID, redirectPort: port });
});

afterEach(async () => {
  clearKnownSecrets();
  await sn.close();
  await rm(dir, { recursive: true, force: true });
});

function deps(extra: Partial<MainDeps> = {}): MainDeps {
  return {
    io: { out: (t) => (out += t), err: (t) => (err += t) },
    logger: createLogger({ level: 'warn', stream: { write: (l) => (err += l) } }),
    env: {},
    pathContext,
    dispatcher: sn.agent,
    signal: new AbortController().signal,
    ...extra,
  };
}

function run(args: string[], extra: Partial<MainDeps> = {}): Promise<number> {
  return main([...args, '--config', configPath], deps(extra));
}

function mockToken(): void {
  sn.pool.intercept({ path: '/oauth_token.do', method: 'POST' }).reply(
    200,
    {
      access_token: 'synthetic-access-1',
      refresh_token: 'synthetic-refresh-1',
      token_type: 'Bearer',
      expires_in: 1800,
    },
    JSON_HEADERS,
  );
}

function mockMe(status = 200, records: unknown[] = [{ user_name: 'synthetic.person\u001b[31m' }]) {
  let auth = '';
  sn.pool
    .intercept({ path: (p) => p.startsWith('/api/now/table/sys_user?'), method: 'GET' })
    .reply((opts) => {
      const headers = opts.headers as Record<string, string>;
      const key = Object.keys(headers).find((k) => k.toLowerCase() === 'authorization');
      auth = key === undefined ? '' : String(headers[key]);
      return {
        statusCode: status,
        data: JSON.stringify(status === 200 ? { result: records } : { error: { message: 'no' } }),
        responseOptions: JSON_HEADERS,
      };
    });
  return () => auth;
}

async function storedFile(): Promise<string> {
  return readFile(credentialsPath(pathContext), 'utf8');
}

describe('switchboard (no command)', () => {
  it('prints the version and help', async () => {
    expect(await main(['--version'], deps())).toBe(0);
    expect(out).toBe(`${VERSION}\n`);
    expect(await main(['--help'], deps())).toBe(0);
    expect(out).toContain('login');
    expect(out).toContain('logout');
  });

  it('fails on an unknown command', async () => {
    expect(await main(['nope'], deps())).toBe(1);
    expect(err).toContain('nope');
  });
});

describe('switchboard login', () => {
  it('signs in through the browser and shows who is signed in', async () => {
    mockToken();
    const sentAuth = mockMe();
    const opened: string[] = [];
    const code = await run(['login', 'dev'], {
      openBrowser: async (url) => {
        opened.push(url);
        await approve(url);
      },
    });
    expect(code).toBe(0);
    expect(out).toBe(
      `Signed in to dev (${MOCK_ORIGIN}) as synthetic.person[31m. Saved in credentials.json.\n`,
    );
    expect(err).toContain('Opening your browser');
    expect(err).toContain(opened[0]);
    expect(sentAuth()).toBe('Bearer synthetic-access-1');
    const file = JSON.parse(await storedFile()) as { entries: Record<string, string> };
    expect(file.entries['dev:refresh']).toBe(
      serializeStoredUserToken({ origin: MOCK_ORIGIN, clientId: CLIENT_ID }, 'synthetic-refresh-1'),
    );
  });

  it('only prints the URL with --no-browser', async () => {
    mockToken();
    mockMe();
    let pending: Promise<void> | undefined;
    const code = await run(['login', 'dev', '--no-browser'], {
      openBrowser: () => Promise.reject(new Error('must not be called')),
      io: {
        out: (t) => (out += t),
        err: (t) => {
          err += t;
          const m = /https:\/\/\S+/.exec(t);
          if (m !== null) pending = approve(m[0]);
        },
      },
    });
    await pending;
    expect(code).toBe(0);
    expect(err).toContain('Open this URL in your browser');
  });

  it('explains a 403 on the identity check (missing useraccount scope)', async () => {
    mockToken();
    mockMe(403);
    const code = await run(['login', 'dev'], { openBrowser: (url) => approve(url) });
    expect(code).toBe(1);
    expect(err).toContain('reading your own user record failed');
    expect(err).toContain('useraccount');
    // The sign-in itself was kept.
    expect(await storedFile()).toContain('dev:refresh');
  });

  it('reports an unexpected identity answer', async () => {
    mockToken();
    mockMe(200, []);
    expect(await run(['login', 'dev'], { openBrowser: (url) => approve(url) })).toBe(1);
    expect(err).toContain('did not return exactly one user record');
  });

  it('reports a timeout', async () => {
    const code = await run(['login', 'dev'], {
      openBrowser: () => Promise.resolve(),
      loginTimeoutMs: 20,
    });
    expect(code).toBe(1);
    expect(err).toContain('LOGIN_TIMEOUT');
    expect(err).toContain('Hint:');
  });

  it('refuses instances that do not use oauth_user', async () => {
    await writeConfig({ mode: 'basic', username: 'u', password: 'env:SN_PASSWORD' });
    expect(await run(['login', 'dev'])).toBe(1);
    expect(err).toContain('only for oauth_user');
  });

  it('names the configured aliases for an unknown one', async () => {
    expect(await run(['login', 'prod'])).toBe(1);
    expect(err).toContain('Unknown instance "prod". Configured: dev');
  });

  it('reports config errors with their paths', async () => {
    await writeConfig({ mode: 'oauth_user', clientId: CLIENT_ID, redirectPort: 80 });
    expect(await run(['login', 'dev'])).toBe(1);
    expect(err).toContain('CONFIG_INVALID');
    expect(err).toContain('redirectPort');
  });

  it('reports unexpected failures without crashing', async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        credentialStore: 'auto',
        instances: {
          dev: {
            url: MOCK_ORIGIN,
            environment: 'development',
            auth: { mode: 'oauth_user', clientId: CLIENT_ID },
          },
        },
      }),
    );
    const code = await run(['login', 'dev'], {
      loadKeyring: () => Promise.reject(new Error('synthetic loader failure')),
    });
    expect(code).toBe(1);
    expect(err).toContain('unexpected error: synthetic loader failure');
  });

  it('mentions a file-store fallback', async () => {
    await writeFile(
      configPath,
      JSON.stringify({
        credentialStore: 'auto',
        instances: {
          dev: {
            url: MOCK_ORIGIN,
            environment: 'development',
            auth: { mode: 'oauth_user', clientId: CLIENT_ID, redirectPort: port },
          },
        },
      }),
    );
    mockToken();
    mockMe();
    const code = await run(['login', 'dev'], {
      loadKeyring: () => Promise.resolve(null),
      openBrowser: (url) => approve(url),
    });
    expect(code).toBe(0);
    expect(err).toContain('Note: the sign-in goes to credentials.json');
  });
});

describe('switchboard logout', () => {
  // Written 0600 like the file store does: on POSIX the store refuses a file others can read.
  async function storeToken(): Promise<void> {
    const file = credentialsPath(pathContext);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        entries: {
          'dev:refresh': serializeStoredUserToken(
            { origin: MOCK_ORIGIN, clientId: CLIENT_ID },
            'synthetic-refresh-1',
          ),
        },
      }),
      { mode: 0o600 },
    );
    await chmod(file, 0o600); // explicit, whatever the umask
  }

  it('revokes and removes the stored sign-in', async () => {
    await storeToken();
    sn.pool
      .intercept({ path: '/oauth_revoke_token.do?token=synthetic-refresh-1', method: 'GET' })
      .reply(200, '');
    expect(await run(['logout', 'dev'])).toBe(0);
    expect(out).toContain('Signed out of dev');
    expect(await storedFile()).not.toContain('dev:refresh');
  });

  it('only removes the local copy with --no-revoke', async () => {
    await storeToken();
    expect(await run(['logout', 'dev', '--no-revoke'])).toBe(0);
    expect(out).toContain('not revoked on the instance');
  });

  it('says so when revocation fails', async () => {
    await storeToken();
    sn.pool
      .intercept({ path: (p) => p.startsWith('/oauth_revoke_token.do'), method: 'GET' })
      .reply(500, '')
      .times(3);
    expect(await run(['logout', 'dev'])).toBe(1);
    expect(out).toContain('Removed the stored sign-in');
    expect(err).toContain('Manage Tokens');
    expect(err).not.toContain('synthetic-refresh-1');
  });

  it('is a no-op when nobody is signed in', async () => {
    expect(await run(['logout', 'dev'])).toBe(0);
    expect(out).toContain('nothing to do');
  });
});

describe('printable', () => {
  it('drops control, bidi and separator characters', () => {
    const odd = [0x202e, 0x2028, 0x200b].map((c) => String.fromCharCode(c));
    const [nul, esc, del] = [0x00, 0x1b, 0x7f].map((c) => String.fromCharCode(c));
    expect(
      printable(
        `a${nul ?? ''}b${esc ?? ''}c${del ?? ''}d${odd[0] ?? ''}e${odd[1] ?? ''}f${odd[2] ?? ''}g`,
      ),
    ).toBe('abcdefg');
  });
});

describe('Ctrl+C wiring', () => {
  it('listens for SIGINT only while a login runs', async () => {
    const before = process.listenerCount('SIGINT');
    const { signal: _unused, ...rest } = deps({ openBrowser: () => Promise.resolve() });
    void _unused;
    let during = -1;
    const code = await main(['login', 'dev', '--config', configPath], {
      ...rest,
      loginTimeoutMs: 20,
      openBrowser: () => {
        during = process.listenerCount('SIGINT');
        return Promise.resolve();
      },
    });
    expect(code).toBe(1);
    expect(during).toBe(before + 1);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});
