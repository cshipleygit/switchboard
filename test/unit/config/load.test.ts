import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import {
  buildEnvModeInput,
  isFlagOn,
  loadConfig,
  parseJson,
  MAX_CONFIG_BYTES,
  validateConfig,
} from '../../../src/config/load.js';
import type { PathContext } from '../../../src/config/paths.js';

// Synthetic values only.
const URL_OK = 'https://example1.service-now.com';
const LITERAL = 'Synthetic-Literal-Pw-5521';

let dir: string;
let ctx: PathContext;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'switchboard-load-'));
  // A fake Linux home inside the temp dir, so the real user config is never read.
  const xdg = path.join(dir, 'xdg');
  ctx = {
    platform: process.platform === 'win32' ? 'win32' : 'linux',
    env: { XDG_CONFIG_HOME: xdg, APPDATA: xdg },
    homedir: path.join(dir, 'home'),
  };
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fileConfig(instance: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    instances: {
      dev: {
        url: URL_OK,
        environment: 'development',
        auth: { mode: 'basic', username: 'env:SN_USERNAME', password: 'env:SN_PASSWORD' },
        tiers: ['write'],
        ...instance,
      },
    },
  };
}

async function writeJson(name: string, value: unknown): Promise<string> {
  const p = path.join(dir, name);
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, JSON.stringify(value));
  return p;
}

async function loadError(options: Parameters<typeof loadConfig>[0]): Promise<ConfigError> {
  try {
    await loadConfig(options);
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    return err as ConfigError;
  }
  throw new Error('expected loadConfig to fail');
}

describe('loadConfig: file mode', () => {
  it('loads --config', async () => {
    const p = await writeJson('c.json', fileConfig());
    const loaded = await loadConfig({ configPath: p, env: {}, pathContext: ctx });
    expect(loaded.source).toEqual({ kind: 'file', path: p });
    expect(loaded.readOnly).toBe(false);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.config.instances['dev']?.tiers).toEqual(['write']);
  });

  it('uses SWITCHBOARD_CONFIG when --config is absent', async () => {
    const p = await writeJson('c.json', fileConfig());
    const loaded = await loadConfig({ env: { SWITCHBOARD_CONFIG: p }, pathContext: ctx });
    expect(loaded.source).toEqual({ kind: 'file', path: p });
  });

  it('prefers --config over SWITCHBOARD_CONFIG', async () => {
    const p = await writeJson('c.json', fileConfig());
    const loaded = await loadConfig({
      configPath: p,
      env: { SWITCHBOARD_CONFIG: '/nope.json' },
      pathContext: ctx,
    });
    expect(loaded.source).toEqual({ kind: 'file', path: p });
  });

  it('uses the OS default path when it exists', async () => {
    const p = await writeJson(path.join('xdg', 'switchboard', 'config.json'), fileConfig());
    const loaded = await loadConfig({ env: {}, pathContext: ctx });
    expect(loaded.source).toEqual({ kind: 'file', path: p });
  });

  it('fails with CONFIG_NOT_FOUND for a missing explicit file', async () => {
    const e = await loadError({
      configPath: path.join(dir, 'missing.json'),
      env: {},
      pathContext: ctx,
    });
    expect(e.code).toBe('CONFIG_NOT_FOUND');
    expect(e.message).toContain('ENOENT');
  });

  it('fails with CONFIG_NOT_FOUND when the path is a directory', async () => {
    const e = await loadError({ configPath: dir, env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_NOT_FOUND');
  });

  it('fails with CONFIG_NOT_FOUND when nothing is configured', async () => {
    const e = await loadError({ env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_NOT_FOUND');
    expect(e.message).toContain('SN_INSTANCE_URL');
  });

  it('warns that SN_* variables are ignored in file mode', async () => {
    const p = await writeJson('c.json', fileConfig());
    const loaded = await loadConfig({
      configPath: p,
      env: { SN_INSTANCE_URL: URL_OK },
      pathContext: ctx,
    });
    expect(loaded.warnings).toEqual([
      'SN_* environment variables are ignored because a config file is in use',
    ]);
  });

  it('warns about production.allowTiers on a non-production instance', async () => {
    const p = await writeJson('c.json', fileConfig({ production: { allowTiers: ['write'] } }));
    const loaded = await loadConfig({ configPath: p, env: {}, pathContext: ctx });
    expect(loaded.warnings).toEqual([
      'instances.dev.production.allowTiers has no effect on a non-production instance',
    ]);
  });

  it('rejects an inline secret without echoing it', async () => {
    const p = await writeJson(
      'c.json',
      fileConfig({ auth: { mode: 'basic', username: 'u', password: LITERAL } }),
    );
    const e = await loadError({ configPath: p, env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_INLINE_SECRET');
    expect(e.message).not.toContain(LITERAL);
  });
});

describe('loadConfig: parse errors', () => {
  it('reports invalid JSON by line and column only', async () => {
    const p = path.join(dir, 'bad.json');
    await writeFile(p, `{\n  "instances": {\n    "dev": { "password": ${LITERAL} }\n  }\n}`);
    const e = await loadError({ configPath: p, env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_PARSE_ERROR');
    expect(e.message).not.toContain(LITERAL);
    expect(e.message).not.toContain('Synthetic');
    expect(e.message).toMatch(/invalid JSON( at line \d+, column \d+)?$/);
  });

  it('never quotes the input even when V8 would', async () => {
    const p = path.join(dir, 'bad.json');
    await writeFile(p, LITERAL);
    const e = await loadError({ configPath: p, env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_PARSE_ERROR');
    expect(e.message).not.toContain(LITERAL.slice(0, 6));
  });

  it('accepts a UTF-8 BOM', async () => {
    const p = path.join(dir, 'bom.json');
    await writeFile(p, String.fromCharCode(0xfeff) + JSON.stringify(fileConfig()));
    await expect(loadConfig({ configPath: p, env: {}, pathContext: ctx })).resolves.toBeDefined();
  });

  it('rejects files over the size limit', async () => {
    const p = path.join(dir, 'big.json');
    await writeFile(p, ' '.repeat(MAX_CONFIG_BYTES + 1));
    const e = await loadError({ configPath: p, env: {}, pathContext: ctx });
    expect(e.code).toBe('CONFIG_PARSE_ERROR');
  });

  it('parseJson returns the parsed value', () => {
    expect(parseJson('{"a":1}', 'label')).toEqual({ a: 1 });
  });
});

describe('loadConfig: env mode', () => {
  const base = { SN_INSTANCE_URL: URL_OK };

  it('builds one instance that defaults to production and read-only tiers', async () => {
    const loaded = await loadConfig({ env: { ...base }, pathContext: ctx });
    expect(loaded.source).toEqual({ kind: 'env' });
    expect(loaded.config.defaultInstance).toBe('default');
    const inst = loaded.config.instances['default'];
    expect(inst?.environment).toBe('production');
    expect(inst?.tiers).toEqual([]);
    expect(inst?.url).toBe(URL_OK);
    expect(inst?.auth).toEqual({
      mode: 'basic',
      username: 'env:SN_USERNAME',
      password: 'env:SN_PASSWORD',
    });
  });

  it('honours SN_ENVIRONMENT and SWITCHBOARD_TIERS, and trims the URL', async () => {
    const loaded = await loadConfig({
      env: {
        SN_INSTANCE_URL: ` ${URL_OK}/ `,
        SN_ENVIRONMENT: 'development',
        SWITCHBOARD_TIERS: ' write, atf ,,',
      },
      pathContext: ctx,
    });
    expect(loaded.config.instances['default']).toMatchObject({
      environment: 'development',
      tiers: ['atf', 'write'],
      url: URL_OK,
    });
  });

  it.each([
    [
      'oauth_password',
      {},
      {
        mode: 'oauth_password',
        clientId: 'env:SN_CLIENT_ID',
        clientSecret: 'env:SN_CLIENT_SECRET',
        username: 'env:SN_USERNAME',
        password: 'env:SN_PASSWORD',
      },
    ],
    [
      'oauth_client_credentials',
      {},
      {
        mode: 'oauth_client_credentials',
        clientId: 'env:SN_CLIENT_ID',
        clientSecret: 'env:SN_CLIENT_SECRET',
      },
    ],
    ['oauth_user', {}, { mode: 'oauth_user', clientId: 'env:SN_CLIENT_ID', redirectPort: 8766 }],
    [
      'oauth_user',
      { SN_CLIENT_SECRET: 'x' },
      {
        mode: 'oauth_user',
        clientId: 'env:SN_CLIENT_ID',
        clientSecret: 'env:SN_CLIENT_SECRET',
        redirectPort: 8766,
      },
    ],
  ])('maps SN_AUTH_MODE=%s to references', async (mode, extra, expected) => {
    const loaded = await loadConfig({
      env: { ...base, SN_AUTH_MODE: mode, ...extra },
      pathContext: ctx,
    });
    expect(loaded.config.instances['default']?.auth).toEqual(expected);
  });

  it('never copies secret values into the config', () => {
    const input = buildEnvModeInput({
      ...base,
      SN_USERNAME: 'synthetic.user',
      SN_PASSWORD: LITERAL,
    });
    expect(JSON.stringify(input)).not.toContain(LITERAL);
    expect(JSON.stringify(input)).not.toContain('synthetic.user');
  });

  it.each([
    [{ SN_AUTH_MODE: 'ntlm' }, 'SN_AUTH_MODE'],
    [{ SN_INSTANCE_URL: 'http://example1.service-now.com' }, 'SN_INSTANCE_URL'],
    [{ SN_ENVIRONMENT: 'staging' }, 'SN_ENVIRONMENT'],
    [{ SWITCHBOARD_TIERS: 'write,root' }, 'SWITCHBOARD_TIERS'],
  ])('names the variable in errors (%o)', async (extra, variable) => {
    const e = await loadError({ env: { ...base, ...extra }, pathContext: ctx });
    expect(e.code).toBe('CONFIG_INVALID');
    expect(e.issues.map((i) => i.path)).toContain(variable);
  });
});

describe('loadConfig: --env-file', () => {
  it('loads variables from the file without overriding existing ones', async () => {
    const envFile = path.join(dir, 'syn.env');
    await writeFile(
      envFile,
      `SN_INSTANCE_URL=${URL_OK}\nSN_ENVIRONMENT=test\nSN_PASSWORD=${LITERAL}\n`,
    );
    const env: NodeJS.ProcessEnv = { SN_ENVIRONMENT: 'development' };
    const loaded = await loadConfig({ envFile, env, pathContext: ctx });
    expect(env['SN_INSTANCE_URL']).toBe(URL_OK);
    expect(env['SN_PASSWORD']).toBe(LITERAL);
    expect(loaded.config.instances['default']?.environment).toBe('development');
    expect(JSON.stringify(loaded)).not.toContain(LITERAL);
  });

  it('fails with CONFIG_NOT_FOUND for a missing env file', async () => {
    const e = await loadError({
      envFile: path.join(dir, 'missing.env'),
      env: {},
      pathContext: ctx,
    });
    expect(e.code).toBe('CONFIG_NOT_FOUND');
  });

  it('does not read a .env file unless asked', async () => {
    await writeFile(path.join(dir, '.env'), `SN_INSTANCE_URL=${URL_OK}\n`);
    const e = await loadError({ env: {}, pathContext: { ...ctx, homedir: dir } });
    expect(e.code).toBe('CONFIG_NOT_FOUND');
  });
});

describe('SWITCHBOARD_READ_ONLY', () => {
  it('forces every instance to read-only', async () => {
    const p = await writeJson(
      'c.json',
      fileConfig({
        environment: 'production',
        tiers: ['write', 'elevated'],
        production: { allowTiers: ['write'] },
      }),
    );
    const loaded = await loadConfig({
      configPath: p,
      env: { SWITCHBOARD_READ_ONLY: '1' },
      pathContext: ctx,
    });
    expect(loaded.readOnly).toBe(true);
    expect(loaded.config.instances['dev']?.tiers).toEqual([]);
    expect(loaded.config.instances['dev']?.production.allowTiers).toEqual([]);
  });

  it.each([
    [undefined, false],
    ['', false],
    ['0', false],
    [' false ', false],
    ['NO', false],
    ['off', false],
    ['1', true],
    ['true', true],
    ['yes', true],
    ['anything', true],
  ])('isFlagOn(%j) = %s', (value, expected) => {
    expect(isFlagOn(value)).toBe(expected);
  });
});

describe('SWITCHBOARD_ROLE_FILTER (env mode, SPEC §3.2)', () => {
  const env = {
    SN_INSTANCE_URL: 'https://example1.service-now.com',
    SN_ENVIRONMENT: 'development',
  };
  it.each([
    [undefined, 'on'],
    ['off', 'off'],
    [' OFF ', 'off'],
    ['0', 'on'],
    ['false', 'on'],
    ['', 'on'],
  ])('%s → %s', (value, expected) => {
    const input = buildEnvModeInput(
      value === undefined ? env : { ...env, SWITCHBOARD_ROLE_FILTER: value },
    );
    expect((input as { roleFilter: string }).roleFilter).toBe(expected);
  });

  it('defaults to on in a config file', () => {
    expect(
      validateConfig(
        {
          instances: {
            dev: {
              url: 'https://example1.service-now.com',
              environment: 'development',
              auth: { mode: 'basic', username: 'u', password: 'env:P' },
            },
          },
        },
        'file',
      ).roleFilter,
    ).toBe('on');
  });
});
