/** `switchboard runner [alias]` (SPEC §13, 1.19). Temp config; a fake browser opener. */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { NamedBrowser } from '../../../src/cli/browser.js';
import { main } from '../../../src/cli/main.js';
import type { PathContext } from '../../../src/config/paths.js';
import { scriptedPrompter } from '../../helpers/prompter.js';

let dir: string;
let configPath: string;
let ctx: PathContext;
let out: string;
let err: string;
let opened: Array<{ url: string; browser: NamedBrowser | undefined }>;

const instance = (url: string, environment: string) => ({
  url,
  environment,
  auth: { mode: 'basic', username: 'u', password: 'env:X' },
});

async function writeConfig(instances: Record<string, unknown>, defaultInstance?: string) {
  await writeFile(
    configPath,
    JSON.stringify({ ...(defaultInstance === undefined ? {} : { defaultInstance }), instances }),
  );
}

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-runner-'));
  configPath = path.join(dir, 'config.json');
  ctx = { platform: 'linux', env: {}, homedir: dir };
  out = '';
  err = '';
  opened = [];
  await writeConfig({ dev: instance('https://example1.service-now.com', 'development') });
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const run = (argv: string[], answers: boolean[] = []) =>
  main(argv, {
    env: {},
    pathContext: ctx,
    io: { out: (t) => (out += t), err: (t) => (err += t) },
    openBrowser: async (url, browser) => {
      opened.push({ url, browser });
    },
    prompter: scriptedPrompter(answers),
  });

const URL_DEV =
  'https://example1.service-now.com/atf_test_runner.do?sysparm_scheduled_tests_only=true';

describe('switchboard runner', () => {
  it('opens the scheduled runner of the only instance in the default browser, with guidance', async () => {
    expect(await run(['runner', '--config', configPath])).toBe(0);
    expect(opened).toEqual([{ url: URL_DEV, browser: undefined }]);
    expect(out).toContain(URL_DEV);
    expect(out).toContain('visible');
    expect(out).toContain('spare machine');
  });

  it('--browser opens a new window of the named browser; --no-browser only prints', async () => {
    expect(await run(['runner', 'dev', '--config', configPath, '--browser', 'edge'])).toBe(0);
    expect(opened).toEqual([{ url: URL_DEV, browser: 'edge' }]);
    expect(out).toContain('new edge window');
    out = '';
    expect(await run(['runner', 'dev', '--config', configPath, '--no-browser'])).toBe(0);
    expect(opened).toHaveLength(1);
    expect(out).toContain(URL_DEV);
  });

  it('refuses an unknown browser, an unknown alias, and several instances without a default', async () => {
    expect(await run(['runner', '--config', configPath, '--browser', 'opera'])).toBe(1);
    expect(err).toContain('--browser must be one of chrome, edge, firefox');
    expect(await run(['runner', 'nope', '--config', configPath])).toBe(1);
    expect(err).toContain('Unknown instance "nope"');
    await writeConfig({
      dev: instance('https://example1.service-now.com', 'development'),
      test: instance('https://example2.service-now.com', 'test'),
    });
    expect(await run(['runner', '--config', configPath])).toBe(1);
    // Several instances need defaultInstance (config schema), so the config is refused.
    expect(err).toContain('defaultInstance');
    expect(opened).toEqual([]);
  });

  it('uses the default instance among several', async () => {
    await writeConfig(
      {
        dev: instance('https://example1.service-now.com', 'development'),
        test: instance('https://example2.service-now.com', 'test'),
      },
      'test',
    );
    expect(await run(['runner', '--config', configPath])).toBe(0);
    expect(opened[0]?.url).toBe(
      'https://example2.service-now.com/atf_test_runner.do?sysparm_scheduled_tests_only=true',
    );
  });

  it('asks before opening a production runner', async () => {
    await writeConfig({ prod: instance('https://example3.service-now.com', 'production') });
    expect(await run(['runner', '--config', configPath], [false])).toBe(1);
    expect(opened).toEqual([]);
    expect(err).toContain('production');
    expect(await run(['runner', '--config', configPath], [true])).toBe(0);
    expect(opened).toHaveLength(1);
  });
});
