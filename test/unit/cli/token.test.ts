import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../src/cli/main.js';
import type { PathContext } from '../../../src/config/paths.js';
import { updateConfigFile } from '../../../src/config/write.js';
import { BearerVerifier, createToken, tokenId } from '../../../src/server/http-guards.js';

const CONFIG = {
  instances: {
    dev: {
      url: 'https://example1.service-now.com',
      environment: 'development',
      auth: { mode: 'basic', username: 'u', password: 'env:SYNTH_PW' },
    },
  },
};

let dir: string;
let configPath: string;
let ctx: PathContext;
let out: string;
let err: string;
let seed = 0;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-token-'));
  configPath = path.join(dir, 'config.json');
  ctx = { platform: 'linux', env: { XDG_CONFIG_HOME: dir }, homedir: dir };
  await writeFile(configPath, JSON.stringify(CONFIG));
  out = '';
  err = '';
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function run(argv: string[], env: NodeJS.ProcessEnv = {}): Promise<number> {
  return main(argv, {
    env,
    pathContext: ctx,
    io: { out: (t) => (out += t), err: (t) => (err += t) },
    random: () => Buffer.alloc(32, ++seed),
  });
}

async function storedHashes(): Promise<string[]> {
  const raw = JSON.parse(await readFile(configPath, 'utf8')) as {
    http?: { tokenHashes?: string[] };
  };
  return raw.http?.tokenHashes ?? [];
}

describe('switchboard token', () => {
  it('create prints the token once on stdout and stores only its hash', async () => {
    expect(await run(['token', 'create', '--config', configPath])).toBe(0);
    const token = out.trim();
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const hashes = await storedHashes();
    expect(hashes).toHaveLength(1);
    expect(new BearerVerifier(hashes).verify(token)).toBe(0);
    const file = await readFile(configPath, 'utf8');
    expect(file).not.toContain(token);
    expect(err).not.toContain(token);
    expect(err).toContain(tokenId(hashes[0] as string));
    expect(err).toContain('restarts');
    // The rest of the config is kept.
    expect(JSON.parse(file)).toMatchObject(CONFIG);
  });

  it('list shows ids, revoke removes one by unique prefix', async () => {
    await run(['token', 'create', '--config', configPath]);
    await run(['token', 'create', '--config', configPath]);
    const [first, second] = await storedHashes();
    out = '';
    expect(await run(['token', 'list', '--config', configPath])).toBe(0);
    expect(out).toBe(`${tokenId(first as string)}\n${tokenId(second as string)}\n`);
    expect(out).not.toContain('sha256:');

    out = '';
    const id = tokenId(first as string)
      .slice(0, 8)
      .toUpperCase();
    expect(await run(['token', 'revoke', id, '--config', configPath])).toBe(0);
    expect(out).toContain(`Revoked token ${tokenId(first as string)}`);
    expect(await storedHashes()).toEqual([second]);
  });

  it('list says so when there are no tokens', async () => {
    expect(await run(['token', 'list', '--config', configPath])).toBe(0);
    expect(out).toContain('No HTTP tokens');
  });

  it('revoke rejects a short or non-hex id, an unknown id and an ambiguous one', async () => {
    expect(await run(['token', 'revoke', 'abc', '--config', configPath])).toBe(1);
    expect(err).toContain('8 or more hex');
    expect(await run(['token', 'revoke', 'deadbeef', '--config', configPath])).toBe(1);
    expect(err).toContain('No token with id deadbeef');

    const a = createToken(() => Buffer.alloc(32, 1)).hash;
    const twin = `sha256:${a.slice(7, 15)}${'0'.repeat(56)}`;
    await writeFile(configPath, JSON.stringify({ ...CONFIG, http: { tokenHashes: [a, twin] } }));
    err = '';
    expect(await run(['token', 'revoke', a.slice(7, 15), '--config', configPath])).toBe(1);
    expect(err).toContain('matches 2 tokens');
    expect(await storedHashes()).toEqual([a, twin]);
  });

  it('refuses env mode: tokens need a config file', async () => {
    const code = await run(['token', 'create'], {
      SN_INSTANCE_URL: 'https://example1.service-now.com',
    });
    expect(code).toBe(1);
    expect(err).toContain('env mode');
  });

  it('keeps other http settings', async () => {
    await writeFile(
      configPath,
      JSON.stringify({ ...CONFIG, http: { allowedOrigins: ['https://app.example.com'] } }),
    );
    await run(['token', 'create', '--config', configPath]);
    const raw = JSON.parse(await readFile(configPath, 'utf8')) as Record<
      string,
      Record<string, unknown>
    >;
    expect(raw['http']?.['allowedOrigins']).toEqual(['https://app.example.com']);
  });
});

describe('updateConfigFile', () => {
  it('validates the result and leaves the file unchanged on failure', async () => {
    const before = await readFile(configPath, 'utf8');
    await expect(
      updateConfigFile(configPath, (raw) => ({ ...raw, bogus: 1 })),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
    expect(await readFile(configPath, 'utf8')).toBe(before);
  });

  it('rejects a missing file and a non-object top level', async () => {
    await expect(updateConfigFile(path.join(dir, 'nope.json'), (r) => r)).rejects.toMatchObject({
      code: 'CONFIG_NOT_FOUND',
    });
    await writeFile(configPath, '[]');
    await expect(updateConfigFile(configPath, (r) => r)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
    });
  });

  it('writes on Windows without chmod', async () => {
    await updateConfigFile(configPath, (raw) => ({ ...raw, roleFilter: 'off' }), 'win32');
    expect(JSON.parse(await readFile(configPath, 'utf8'))).toMatchObject({ roleFilter: 'off' });
  });
});
