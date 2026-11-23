import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../../src/cli/main.js';
import { runSetup } from '../../../../src/cli/setup/wizard.js';
import { loadConfig } from '../../../../src/config/load.js';
import { credentialsPath, type PathContext } from '../../../../src/config/paths.js';
import { scriptedPrompter } from '../../../helpers/prompter.js';

const SECRET = 'synthetic-secret-pw-8f3a91c2';
const URL = 'https://example1.service-now.com';

let dir: string;
let ctx: PathContext;
let configFile: string;
let cwd: string;
let out: string;
let err: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-wizard-'));
  cwd = path.join(dir, 'proj');
  await mkdir(cwd);
  ctx = {
    platform: 'linux',
    env: { XDG_CONFIG_HOME: path.join(dir, 'cfg') },
    homedir: path.join(dir, 'home'),
  };
  configFile = path.join(dir, 'cfg', 'switchboard', 'config.json');
  out = '';
  err = '';
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const io = { out: (t: string) => (out += t), err: (t: string) => (err += t) };

async function allFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const e of await readdir(root, { withFileTypes: true, recursive: true })) {
    if (e.isFile()) found.push(path.join(e.parentPath, e.name));
  }
  return found;
}

/** No file other than the credential store may contain the secret; nor may any output. */
async function assertNoSecrets(): Promise<void> {
  for (const f of await allFiles(dir)) {
    if (path.basename(f) === 'credentials.json') continue;
    expect(await readFile(f, 'utf8'), f).not.toContain(SECRET);
  }
  expect(out + err).not.toContain(SECRET);
}

function deps(answers: (string | boolean | string[])[], extra: Record<string, unknown> = {}) {
  const prompter = scriptedPrompter(answers);
  return {
    prompter,
    run: () =>
      runSetup({
        io,
        prompter,
        pathContext: ctx,
        cwd,
        configPath: configFile,
        env: {},
        loadKeyring: () => Promise.resolve(null),
        now: () => new Date('2026-11-22T09:15:00.000Z'),
        ...extra,
      }),
  };
}

describe('setup wizard', () => {
  it('env-var secrets: writes the config and every client file, with no secret values', async () => {
    const d = deps([
      'dev',
      URL,
      'development',
      'basic',
      'env',
      'SN_USERNAME',
      'SN_PASSWORD',
      ['write'],
      'standard',
      true,
      // vscode: Copilot harness, project scope
      true,
      'project',
      'copilot-project',
      true,
      // Claude Desktop (user scope only: no scope question)
      true,
      true,
      // Claude Code: user scope
      true,
      'user',
      true,
      // Cursor: project scope
      true,
      'project',
      true,
    ]);
    expect(await d.run()).toBe(0);
    expect(d.prompter.remaining()).toBe(0);

    const loaded = await loadConfig({ configPath: configFile, env: {}, pathContext: ctx });
    expect(loaded.config.instances['dev']).toMatchObject({
      environment: 'development',
      tiers: ['write'],
      auth: { mode: 'basic', username: 'env:SN_USERNAME', password: 'env:SN_PASSWORD' },
    });
    expect(out).toContain('SN_USERNAME, SN_PASSWORD');

    const mcp = JSON.parse(await readFile(path.join(cwd, '.mcp.json'), 'utf8')) as {
      mcpServers: { switchboard: { env: unknown; tools: unknown } };
    };
    expect(mcp.mcpServers.switchboard.env).toEqual({ SWITCHBOARD_CONFIG: configFile });
    expect(mcp.mcpServers.switchboard.tools).toEqual(['*']);
    for (const f of [
      path.join(ctx.homedir, '.config', 'Claude', 'claude_desktop_config.json'),
      path.join(ctx.homedir, '.claude.json'),
      path.join(cwd, '.cursor', 'mcp.json'),
    ]) {
      const j = JSON.parse(await readFile(f, 'utf8')) as { mcpServers: Record<string, unknown> };
      expect(Object.keys(j.mcpServers)).toEqual(['switchboard']);
    }
    expect(out).toMatch(/Copilot allows 128 tools/);
    await assertNoSecrets();
  });

  it('keychain secrets are typed masked, stored in the store, and never written elsewhere', async () => {
    const d = deps([
      'prod1',
      URL,
      'production',
      'basic',
      'keychain',
      'svc_user',
      SECRET,
      ['write', 'elevated'],
      ['write'],
      'minimal',
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(await d.run()).toBe(0);
    const loaded = await loadConfig({ configPath: configFile, env: {}, pathContext: ctx });
    expect(loaded.config.instances['prod1']).toMatchObject({
      environment: 'production',
      tiers: ['elevated', 'write'],
      production: { allowTiers: ['write'] },
      auth: { username: 'svc_user', password: 'keychain:prod1-password' },
    });
    expect(out).toMatch(/WARNING: this is a production instance/);
    expect(out).toMatch(/not encrypted/); // no keyring in this test: the file store
    expect(await readFile(credentialsPath(ctx), 'utf8')).toContain(SECRET);
    await assertNoSecrets();
  });

  it('adds to an existing config, keeps its content, backs it up and sets the default', async () => {
    await mkdir(path.dirname(configFile), { recursive: true });
    const existing = {
      profiles: ['itsm'],
      instances: {
        old: {
          url: URL,
          environment: 'test',
          auth: { mode: 'basic', username: 'u', password: 'env:OLD_PW' },
        },
      },
    };
    await writeFile(configFile, JSON.stringify(existing));
    const d = deps([
      'old',
      'new1',
      URL.replace('example1', 'example2'),
      'development',
      'oauth_user',
      'client-abc',
      [],
      'standard',
      true,
      false,
      false,
      false,
      false,
    ]);
    expect(await d.run()).toBe(0);
    const loaded = await loadConfig({ configPath: configFile, env: {}, pathContext: ctx });
    expect(Object.keys(loaded.config.instances).sort()).toEqual(['new1', 'old']);
    expect(loaded.config.defaultInstance).toBe('old');
    expect(loaded.config.profiles).toEqual(['itsm']);
    expect(out).toContain('"old" already exists');
    expect(out).toContain('switchboard login new1');
    const baks = (await readdir(path.dirname(configFile))).filter((f) => f.includes('.bak-'));
    expect(baks).toEqual(['config.json.bak-20261122T091500Z']);
    expect(
      JSON.parse(await readFile(path.join(path.dirname(configFile), baks[0] as string), 'utf8')),
    ).toEqual(existing);
  });

  it('merges into an existing client file, preserving other servers, and asks scope each time', async () => {
    const file = path.join(cwd, '.cursor', 'mcp.json');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({ mcpServers: { keep: { command: 'x' } } }));
    const d = deps([
      'dev',
      URL,
      'development',
      'oauth_user',
      'c1',
      [],
      'standard',
      true,
      false,
      false,
      false,
      true,
      'project',
      true,
    ]);
    await d.run();
    const j = JSON.parse(await readFile(file, 'utf8')) as { mcpServers: Record<string, unknown> };
    expect(Object.keys(j.mcpServers).sort()).toEqual(['keep', 'switchboard']);
    expect(d.prompter.asked.filter((q) => q.startsWith('Project or user scope?'))).toHaveLength(1);
    expect((await readdir(path.dirname(file))).some((f) => f.includes('.bak-'))).toBe(true);
  });

  it('writes nothing when the user declines, and reports a cancelled wizard', async () => {
    const d = deps(['dev', URL, 'development', 'oauth_user', 'c1', [], 'standard', false]);
    expect(await d.run()).toBe(0);
    await expect(readFile(configFile)).rejects.toThrow();
    const cancelled = deps(['dev', URL]);
    await expect(cancelled.run()).rejects.toThrow(/cancelled/);
  });

  it('suggests production for a URL without "dev", and offers custom domains', async () => {
    const d = deps(
      [
        'x',
        'https://snow.example.org',
        true,
        'production',
        'oauth_user',
        'c1',
        [],
        'standard',
        true,
        false,
        false,
        false,
        false,
      ],
      { tools: [] },
    );
    expect(await d.run()).toBe(0);
    const loaded = await loadConfig({ configPath: configFile, env: {}, pathContext: ctx });
    expect(loaded.config.instances['x']?.allowCustomDomain).toBe(true);
  });

  it('runs the doctor for the new instance when one is provided', async () => {
    const seen: string[] = [];
    const d = deps(
      [
        'dev',
        URL,
        'development',
        'oauth_user',
        'c1',
        [],
        'standard',
        true,
        false,
        false,
        false,
        false,
      ],
      {
        runDoctor: (alias: string, file: string) => {
          seen.push(alias, file);
          return Promise.resolve(0);
        },
      },
    );
    await d.run();
    expect(seen).toEqual(['dev', configFile]);
  });

  it('is reachable as `switchboard setup` through main()', async () => {
    const prompter = scriptedPrompter([
      'dev',
      URL,
      'development',
      'oauth_user',
      'c1',
      [],
      'standard',
      false,
    ]);
    const code = await main(['setup', '--config', configFile], {
      io,
      prompter,
      env: {},
      pathContext: ctx,
      cwd,
    });
    expect(code).toBe(0);
    expect(out).toContain('switchboard setup');
    const aborted = await main(['setup'], {
      io,
      prompter: scriptedPrompter([]),
      env: {},
      pathContext: ctx,
      cwd,
    });
    expect(aborted).toBe(1);
    expect(err).toContain('setup cancelled');
  });
});
