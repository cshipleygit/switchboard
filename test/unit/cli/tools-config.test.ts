import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../../../src/cli/main.js';
import type { PathContext } from '../../../src/config/paths.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';

let dir: string;
let configPath: string;
let ctx: PathContext;
let out: string;
let err: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-tools-'));
  configPath = path.join(dir, 'config.json');
  ctx = { platform: 'linux', env: {}, homedir: dir };
  out = '';
  err = '';
  await writeFile(
    configPath,
    JSON.stringify({
      profiles: ['developer'],
      instances: {
        dev: {
          url: 'https://example1.service-now.com',
          environment: 'development',
          auth: { mode: 'basic', username: 'u', password: 'env:X' },
          tiers: ['write'],
        },
      },
    }),
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = (argv: string[], env: NodeJS.ProcessEnv = {}) =>
  main(argv, { env, pathContext: ctx, io: { out: (t) => (out += t), err: (t) => (err += t) } });

describe('switchboard tools', () => {
  it('lists the tools the server would register, filtered by the config', async () => {
    expect(await run(['tools', '--config', configPath, '--json'])).toBe(0);
    const j = JSON.parse(out) as { profiles: string[]; tools: { name: string; tier: string }[] };
    expect(j.profiles).toEqual(['developer']);
    const names = j.tools.map((t) => t.name);
    // write tier is on, elevated is not: dev artifact writes are hidden, reads stay.
    expect(names).toContain('table_create');
    expect(names).toContain('script_search');
    expect(names).not.toContain('incident_create'); // not in the developer profile
    expect(names.length).toBeLessThan(ALL_TOOLS.length);
    expect([...names].sort()).toEqual(names);
  });

  it('--profile overrides the config, and the table shows tiers and a summary', async () => {
    expect(await run(['tools', '--config', configPath, '--profile', 'service_desk'])).toBe(0);
    expect(out).toMatch(/^TOOL\s+TIER\s+GROUP/);
    expect(out).toMatch(/incident_create\s+write\s+incident/);
    expect(out).toContain('tools registered for profiles: service_desk');
  });

  it('--all explains what was left out', async () => {
    await run(['tools', '--config', configPath, '--all']);
    expect(out).toContain('Left out:');
    expect(out).toMatch(/group incident is not in the active profiles/);
  });

  it('works without any config (all opt-in tiers off) and says so', async () => {
    expect(await run(['tools'])).toBe(0);
    expect(err).toContain('No configuration found');
    expect(out).not.toMatch(/incident_create/);
    expect(out).toMatch(/incident_get/);
  });

  it('rejects an unknown profile', async () => {
    expect(await run(['tools', '--profile', 'nope'])).toBe(1);
    expect(err).toContain('--profile must be a comma list of');
  });
});

describe('switchboard config', () => {
  it('validate accepts a good file and rejects a bad one with JSON paths', async () => {
    expect(await run(['config', 'validate', '--config', configPath])).toBe(0);
    expect(out).toContain('Config is valid');
    expect(out).toContain('1 instance(s): dev');
    await writeFile(
      configPath,
      JSON.stringify({ instances: { dev: { url: 'https://x.service-now.com' } } }),
    );
    expect(await run(['config', 'validate', '--config', configPath])).toBe(1);
    expect(err).toContain('instances.dev');
  });

  it('path prints the file in use, the default location, or the env-mode note', async () => {
    expect(await run(['config', 'path', '--config', configPath])).toBe(0);
    expect(out.trim()).toBe(configPath);
    out = '';
    expect(
      await run(['config', 'path'], { SWITCHBOARD_CONFIG: path.join(dir, 'missing.json') }),
    ).toBe(0);
    expect(out.trim()).toBe(path.join(dir, 'missing.json'));
    out = '';
    expect(await run(['config', 'path'])).toBe(0);
    expect(out.trim()).toMatch(/switchboard[\\/]config\.json$/);
    out = '';
    const env = {
      SN_INSTANCE_URL: 'https://example1.service-now.com',
      SN_USERNAME: 'u',
      SN_PASSWORD: 'p',
      SN_ENVIRONMENT: 'development',
      XDG_CONFIG_HOME: path.join(dir, 'nowhere'),
    };
    expect(await run(['config', 'path'], env)).toBe(0);
    expect(out).toContain('SN_* environment variables');
  });
});
