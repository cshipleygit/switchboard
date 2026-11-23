import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CLIENTS } from '../../../../src/cli/setup/clients/index.js';
import { applyMerge, planMerge } from '../../../../src/cli/setup/merge.js';
import type { PathContext } from '../../../../src/config/paths.js';

const win: PathContext = {
  platform: 'win32',
  env: { APPDATA: 'C:\\Users\\a\\AppData\\Roaming' },
  homedir: 'C:\\Users\\a',
};
const mac: PathContext = { platform: 'darwin', env: {}, homedir: '/Users/a' };
const linux: PathContext = { platform: 'linux', env: {}, homedir: '/home/a' };

function targets(id: string, ctx: PathContext, cwd = '/proj') {
  const client = CLIENTS.find((c) => c.id === id);
  if (client === undefined) throw new Error(id);
  return Object.fromEntries(client.targets({ cwd, pathContext: ctx }).map((t) => [t.id, t]));
}

describe("client targets (paths and keys from each client's official docs)", () => {
  it('Claude Desktop: per-OS file, mcpServers, user scope only', () => {
    expect(targets('claude-desktop', win)['desktop-user']?.path).toBe(
      'C:\\Users\\a\\AppData\\Roaming\\Claude\\claude_desktop_config.json',
    );
    expect(targets('claude-desktop', mac)['desktop-user']?.path).toBe(
      '/Users/a/Library/Application Support/Claude/claude_desktop_config.json',
    );
    expect(targets('claude-desktop', linux)['desktop-user']?.path).toBe(
      '/home/a/.config/Claude/claude_desktop_config.json',
    );
    const t = targets('claude-desktop', linux);
    expect(Object.keys(t)).toEqual(['desktop-user']);
    expect(t['desktop-user']?.key).toBe('mcpServers');
  });

  it('Claude Code: project .mcp.json and user ~/.claude.json; npx is wrapped on Windows', () => {
    const t = targets('claude-code', linux);
    expect(t['code-project']?.path).toBe('/proj/.mcp.json');
    expect(t['code-user']?.path).toBe('/home/a/.claude.json');
    const spec = { profile: 'standard', configPath: '/c.json', platform: 'linux' as const };
    expect(t['code-project']?.entry(spec)).toMatchObject({ type: 'stdio', command: 'npx' });
    const w = targets('claude-code', win, 'C:\\proj');
    expect(w['code-project']?.entry({ ...spec, platform: 'win32' })).toMatchObject({
      command: 'cmd',
      args: ['/c', 'npx', '-y', '@cshipleygit/switchboard-mcp', 'serve', '--profile', 'standard'],
    });
  });

  it('Cursor: .cursor/mcp.json in the project and in the home folder', () => {
    const t = targets('cursor', linux);
    expect(t['cursor-project']?.path).toBe('/proj/.cursor/mcp.json');
    expect(t['cursor-user']?.path).toBe('/home/a/.cursor/mcp.json');
    expect(t['cursor-user']?.key).toBe('mcpServers');
  });

  it('VS Code: Copilot harness (mcpServers) and deprecated Local harness (servers)', () => {
    const t = targets('vscode', linux);
    expect(t['copilot-project']).toMatchObject({ path: '/proj/.mcp.json', key: 'mcpServers' });
    expect(t['copilot-user']).toMatchObject({
      path: '/home/a/.copilot/mcp-config.json',
      key: 'mcpServers',
    });
    expect(t['local-project']).toMatchObject({ path: '/proj/.vscode/mcp.json', key: 'servers' });
    expect(t['local-user']?.path).toBe('/home/a/.config/Code/User/mcp.json');
    expect(t['local-user']?.notes.join(' ')).toMatch(/deprecated/);
    const home = targets('vscode', { ...linux, env: { COPILOT_HOME: '/x/cp' } });
    expect(home['copilot-user']?.path).toBe('/x/cp/mcp-config.json');
    expect(targets('vscode', win)['local-user']?.path).toBe(
      'C:\\Users\\a\\AppData\\Roaming\\Code\\User\\mcp.json',
    );
  });

  it('every entry holds only the config path in env (no secrets)', () => {
    const spec = { profile: 'itsm', configPath: '/c.json', platform: 'linux' as const };
    for (const c of CLIENTS) {
      for (const t of c.targets({ cwd: '/proj', pathContext: linux })) {
        const e = t.entry(spec);
        expect(e['env']).toEqual({ SWITCHBOARD_CONFIG: '/c.json' });
        expect(JSON.stringify(e)).toContain('--profile');
      }
    }
  });
});

describe('merge into a client config file', () => {
  let dir: string;
  const entry = { command: 'npx', args: ['-y', 'x'], env: { SWITCHBOARD_CONFIG: '/c.json' } };
  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'switchboard-merge-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('creates a missing file (and its folder) without a backup', async () => {
    const file = path.join(dir, 'a', 'b', 'mcp.json');
    const plan = await planMerge(file, 'mcpServers', 'switchboard', entry);
    expect(plan.fileExists).toBe(false);
    const res = await applyMerge(plan);
    expect(res.backupPath).toBeUndefined();
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      mcpServers: { switchboard: entry },
    });
  });

  it('keeps foreign servers and other keys, backs up the original, writes atomically', async () => {
    const file = path.join(dir, 'mcp.json');
    const original = {
      theme: 'dark',
      mcpServers: { other: { command: 'node', args: ['o.js'] } },
    };
    await writeFile(file, JSON.stringify(original));
    const plan = await planMerge(file, 'mcpServers', 'switchboard', entry);
    expect(plan.replaces).toBe(false);
    const res = await applyMerge(plan, new Date('2026-11-22T09:15:00.000Z'));
    expect(res.backupPath).toBe(`${file}.bak-20261122T091500Z`);
    expect(JSON.parse(await readFile(res.backupPath as string, 'utf8'))).toEqual(original);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
      theme: 'dark',
      mcpServers: { other: original.mcpServers.other, switchboard: entry },
    });
    expect((await readdir(dir)).filter((f) => f.endsWith('.tmp'))).toEqual([]);
  });

  it('flags an existing switchboard entry as replaced', async () => {
    const file = path.join(dir, 'mcp.json');
    await writeFile(file, JSON.stringify({ servers: { switchboard: { command: 'old' } } }));
    const plan = await planMerge(file, 'servers', 'switchboard', entry);
    expect(plan.replaces).toBe(true);
  });

  it('refuses files it cannot rewrite faithfully, changing nothing', async () => {
    const file = path.join(dir, 'mcp.json');
    await writeFile(file, '{\n  // a comment\n  "servers": {}\n}\n');
    await expect(planMerge(file, 'servers', 'switchboard', entry)).rejects.toThrow(
      /not plain JSON/,
    );
    await writeFile(file, '[]');
    await expect(planMerge(file, 'servers', 'switchboard', entry)).rejects.toThrow(/top level/);
    await writeFile(file, '{"servers": []}');
    await expect(planMerge(file, 'servers', 'switchboard', entry)).rejects.toThrow(
      /must be an object/,
    );
    await mkdir(path.join(dir, 'd'));
    await expect(planMerge(path.join(dir, 'd'), 'servers', 'x', entry)).rejects.toThrow(
      /Cannot read/,
    );
    expect(await readdir(dir)).toContain('mcp.json');
  });

  it('treats an empty file and a BOM as fine', async () => {
    const file = path.join(dir, 'mcp.json');
    await writeFile(file, '');
    expect((await planMerge(file, 'servers', 'switchboard', entry)).fileExists).toBe(true);
    await writeFile(file, '\ufeff{"servers":{}}');
    expect((await planMerge(file, 'servers', 'switchboard', entry)).replaces).toBe(false);
  });
});
