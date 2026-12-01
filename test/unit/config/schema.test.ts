import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../../src/config/errors.js';
import { validateConfig } from '../../../src/config/load.js';
import { parseInstanceUrl } from '../../../src/config/schema.js';

// Synthetic values only.
const URL_OK = 'https://example1.service-now.com';
const basicAuth = { mode: 'basic', username: 'env:SN_USERNAME', password: 'env:SN_PASSWORD' };

function minimal(
  overrides: Record<string, unknown> = {},
  instanceOverrides: Record<string, unknown> = {},
) {
  return {
    instances: {
      dev: { url: URL_OK, environment: 'development', auth: basicAuth, ...instanceOverrides },
    },
    ...overrides,
  };
}

function expectConfigError(input: unknown, code: string, path?: string): ConfigError {
  try {
    validateConfig(input, 'file');
  } catch (err) {
    expect(err).toBeInstanceOf(ConfigError);
    const e = err as ConfigError;
    expect(e.code).toBe(code);
    if (path !== undefined) expect(e.issues.map((i) => i.path)).toContain(path);
    return e;
  }
  throw new Error('expected validateConfig to throw');
}

describe('config schema: accepted inputs', () => {
  it('fills every default for a minimal config', () => {
    const c = validateConfig(minimal(), 'file');
    expect(c).toEqual({
      defaultInstance: 'dev',
      profiles: ['standard'],
      instances: {
        dev: {
          url: URL_OK,
          environment: 'development',
          auth: basicAuth,
          tiers: [],
          production: { allowTiers: [] },
          updateSet: { requireNonDefault: true },
          cmdb: { discoverySource: 'ServiceNow' },
          timeouts: { readMs: 30000, writeMs: 60000 },
          allowCustomDomain: false,
        },
      },
      http: { tokenHashes: [], allowedOrigins: [], allowedHosts: [] },
      credentialStore: 'auto',
      roleFilter: 'on',
      uploads: { allowedDirs: [] },
      limits: { maxRecords: 1000, defaultLimit: 20, maxFieldChars: 4000, maxResultBytes: 262144 },
      logging: { level: 'info', file: null },
      telemetry: { otlpEndpoint: null, includeInstanceHost: false },
    });
  });

  it('accepts an OTLP endpoint and refuses credentials, a query or another scheme', () => {
    const withEndpoint = (otlpEndpoint: string) =>
      validateConfig({ ...minimal(), telemetry: { otlpEndpoint } }, 'file');
    expect(withEndpoint('http://localhost:4318').telemetry).toEqual({
      otlpEndpoint: 'http://localhost:4318',
      includeInstanceHost: false,
    });
    expect(withEndpoint('https://otel.example.com/collector').telemetry.otlpEndpoint).toBe(
      'https://otel.example.com/collector',
    );
    for (const bad of [
      'http://user:pw@localhost:4318',
      'http://localhost:4318?key=1',
      'http://localhost:4318#x',
      'ftp://localhost:4318',
      'localhost:4318',
    ]) {
      expect(() => withEndpoint(bad), bad).toThrow(/telemetry\.otlpEndpoint/);
    }
  });

  it('accepts a full config with every auth mode', () => {
    const c = validateConfig(
      {
        $schema: 'https://example.invalid/switchboard.schema.json',
        defaultInstance: 'dev',
        profiles: ['developer', 'cmdb', 'developer'],
        instances: {
          dev: {
            url: `${URL_OK}/`,
            environment: 'development',
            auth: basicAuth,
            tiers: ['write', 'atf', 'read', 'write'],
            updateSet: { requireNonDefault: false },
            cmdb: { discoverySource: 'SyntheticSource' },
            timeouts: { readMs: 5000, writeMs: 10000 },
          },
          test: {
            url: 'https://example2.service-now.com',
            environment: 'test',
            auth: {
              mode: 'oauth_password',
              clientId: 'synthetic-client-id',
              clientSecret: 'keychain:test:client',
              username: 'synthetic.user',
              password: 'keychain:test:password',
            },
          },
          prod: {
            url: 'https://example3.service-now.com',
            environment: 'production',
            auth: {
              mode: 'oauth_client_credentials',
              clientId: 'env:CID',
              clientSecret: 'env:CSECRET',
            },
            tiers: ['write'],
            production: { allowTiers: ['write'] },
          },
          me: {
            url: 'https://snow.example.org',
            allowCustomDomain: true,
            environment: 'development',
            auth: { mode: 'oauth_user', clientId: 'env:CID' },
          },
          me2: {
            url: 'https://example4.service-now.com',
            environment: 'development',
            auth: {
              mode: 'oauth_user',
              clientId: 'env:CID',
              clientSecret: 'env:CSECRET',
              redirectPort: 9000,
            },
          },
        },
        http: {
          tokenHashes: [`sha256:${'a'.repeat(64)}`],
          allowedOrigins: ['http://localhost:6274'],
        },
        credentialStore: 'file',
        uploads: { allowedDirs: [process.platform === 'win32' ? 'C:\\uploads' : '/srv/uploads'] },
        limits: { maxRecords: 500, defaultLimit: 50 },
        logging: { level: 'debug', file: '/var/log/switchboard.log' },
      },
      'file',
    );
    expect(c.profiles).toEqual(['developer', 'cmdb']);
    expect(c.instances['dev']?.url).toBe(URL_OK);
    expect(c.instances['dev']?.tiers).toEqual(['atf', 'write']);
    expect(c.instances['me']?.auth).toEqual({
      mode: 'oauth_user',
      clientId: 'env:CID',
      redirectPort: 8766,
    });
    expect(c.instances['me2']?.auth).toMatchObject({ redirectPort: 9000 });
    expect(c.limits).toEqual({
      maxRecords: 500,
      defaultLimit: 50,
      maxFieldChars: 4000,
      maxResultBytes: 262144,
    });
  });

  it('accepts http.allowedHosts (SPEC 1.22), lower-cased and deduplicated', () => {
    const c = validateConfig(
      minimal({
        http: {
          allowedHosts: [
            'host.docker.internal:8765',
            'Host.Docker.Internal:8765',
            '192.168.65.254:8765',
            '[fdc4:f303:9324::254]:8765',
            'gateway:1',
          ],
        },
      }),
      'file',
    );
    expect(c.http.allowedHosts).toEqual([
      'host.docker.internal:8765',
      '192.168.65.254:8765',
      '[fdc4:f303:9324::254]:8765',
      'gateway:1',
    ]);
  });

  it('normalises the host to lower case', () => {
    const c = validateConfig(minimal({}, { url: 'https://EXAMPLE1.service-now.com' }), 'file');
    expect(c.instances['dev']?.url).toBe(URL_OK);
  });
});

describe('config schema: rejected inputs', () => {
  const cases: Array<[string, unknown, string]> = [
    ['http URL', minimal({}, { url: 'http://example1.service-now.com' }), 'instances.dev.url'],
    ['URL with path', minimal({}, { url: `${URL_OK}/now` }), 'instances.dev.url'],
    ['URL with query', minimal({}, { url: `${URL_OK}?a=b` }), 'instances.dev.url'],
    ['URL with empty query', minimal({}, { url: `${URL_OK}?` }), 'instances.dev.url'],
    ['URL with fragment', minimal({}, { url: `${URL_OK}#x` }), 'instances.dev.url'],
    [
      'URL with userinfo',
      minimal({}, { url: 'https://u:p@example1.service-now.com' }),
      'instances.dev.url',
    ],
    ['URL with port', minimal({}, { url: `${URL_OK}:8443` }), 'instances.dev.url'],
    ['URL not a URL', minimal({}, { url: 'example1.service-now.com' }), 'instances.dev.url'],
    ['non-ServiceNow host', minimal({}, { url: 'https://snow.example.org' }), 'instances.dev.url'],
    [
      'lookalike host',
      minimal({}, { url: 'https://x.service-now.com.example.org' }),
      'instances.dev.url',
    ],
    [
      'IPv4 host with custom domain',
      minimal({}, { url: 'https://10.0.0.1', allowCustomDomain: true }),
      'instances.dev.url',
    ],
    [
      'single-label custom host',
      minimal({}, { url: 'https://intranet', allowCustomDomain: true }),
      'instances.dev.url',
    ],
    ['URL not a string', minimal({}, { url: 42 }), 'instances.dev.url'],
    ['missing environment', minimal({}, { environment: undefined }), 'instances.dev.environment'],
    ['bad environment', minimal({}, { environment: 'staging' }), 'instances.dev.environment'],
    ['unknown tier', minimal({}, { tiers: ['root'] }), 'instances.dev.tiers[0]'],
    [
      'unknown allowTier',
      minimal({}, { production: { allowTiers: ['root'] } }),
      'instances.dev.production.allowTiers[0]',
    ],
    ['unknown top-level key', minimal({ extra: 1 }), ''],
    ['unknown instance key', minimal({}, { passwrd: 'x' }), 'instances.dev'],
    [
      'unknown auth key',
      minimal({}, { auth: { ...basicAuth, token: 'env:X' } }),
      'instances.dev.auth',
    ],
    ['bad alias', { instances: { Dev: minimal().instances.dev } }, 'instances.Dev'],
    ['no instances', { instances: {} }, 'instances'],
    ['missing instances', {}, 'instances'],
    ['unknown defaultInstance', minimal({ defaultInstance: 'prod' }), 'defaultInstance'],
    [
      'two instances and no default',
      { instances: { a: minimal().instances.dev, b: minimal().instances.dev } },
      'defaultInstance',
    ],
    ['unknown profile', minimal({ profiles: ['everything'] }), 'profiles[0]'],
    ['empty profiles', minimal({ profiles: [] }), 'profiles'],
    ['bad token hash', minimal({ http: { tokenHashes: ['sha256:XYZ'] } }), 'http.tokenHashes[0]'],
    [
      'origin with path',
      minimal({ http: { allowedOrigins: ['https://a.example/x'] } }),
      'http.allowedOrigins[0]',
    ],
    [
      'origin not a URL',
      minimal({ http: { allowedOrigins: ['localhost'] } }),
      'http.allowedOrigins[0]',
    ],
    [
      'origin wrong scheme',
      minimal({ http: { allowedOrigins: ['file:///tmp'] } }),
      'http.allowedOrigins[0]',
    ],
    ...[
      'host.docker.internal',
      'host.docker.internal:',
      'host.docker.internal:0',
      'host.docker.internal:65536',
      '*.docker.internal:8765',
      '*:8765',
      'http://host.docker.internal:8765',
      'host.docker.internal:8765/mcp',
      '[not-ipv6]:8765',
      '::1:8765',
      '-bad.example:8765',
      '',
    ].map((h): [string, unknown, string] => [
      `allowedHosts ${JSON.stringify(h)}`,
      minimal({ http: { allowedHosts: [h] } }),
      'http.allowedHosts[0]',
    ]),
    [
      'relative upload dir',
      minimal({ uploads: { allowedDirs: ['uploads'] } }),
      'uploads.allowedDirs[0]',
    ],
    [
      'defaultLimit above maxRecords',
      minimal({ limits: { maxRecords: 10, defaultLimit: 20 } }),
      'limits.defaultLimit',
    ],
    [
      'timeout too small',
      minimal({}, { timeouts: { readMs: 10 } }),
      'instances.dev.timeouts.readMs',
    ],
    [
      'timeout not an integer',
      minimal({}, { timeouts: { writeMs: 1500.5 } }),
      'instances.dev.timeouts.writeMs',
    ],
    ['unknown auth mode', minimal({}, { auth: { mode: 'ntlm' } }), 'instances.dev.auth.mode'],
    [
      'basic without password',
      minimal({}, { auth: { mode: 'basic', username: 'u' } }),
      'instances.dev.auth.password',
    ],
    [
      'empty username',
      minimal({}, { auth: { ...basicAuth, username: '' } }),
      'instances.dev.auth.username',
    ],
    [
      'malformed username ref',
      minimal({}, { auth: { ...basicAuth, username: 'env:' } }),
      'instances.dev.auth.username',
    ],
    [
      'malformed env ref',
      minimal({}, { auth: { ...basicAuth, password: 'env:1BAD' } }),
      'instances.dev.auth.password',
    ],
    [
      'malformed keychain ref',
      minimal({}, { auth: { ...basicAuth, password: 'keychain:' } }),
      'instances.dev.auth.password',
    ],
    [
      'redirect port too low',
      minimal({}, { auth: { mode: 'oauth_user', clientId: 'c', redirectPort: 80 } }),
      'instances.dev.auth.redirectPort',
    ],
    ['bad credentialStore', minimal({ credentialStore: 'vault' }), 'credentialStore'],
    ['bad roleFilter', minimal({ roleFilter: 'maybe' }), 'roleFilter'],
    ['bad log level', minimal({ logging: { level: 'trace' } }), 'logging.level'],
    ['root not an object', [], ''],
  ];

  it.each(cases)('rejects %s', (_name, input, path) => {
    expectConfigError(input, 'CONFIG_INVALID', path);
  });

  it('formats the message with one line per issue', () => {
    const e = expectConfigError(minimal({ extra: 1 }, { environment: 'x' }), 'CONFIG_INVALID');
    expect(e.message).toMatch(/^Configuration is invalid\.\n/);
    expect(e.message).toContain('instances.dev.environment: ');
    expect(e.message).toContain('(root): ');
  });
});

describe('config schema: inline secrets', () => {
  const LITERAL = 'Synthetic-Literal-Pw-7731';

  const inline: Array<[string, Record<string, unknown>, string]> = [
    ['basic password', { ...basicAuth, password: LITERAL }, 'instances.dev.auth.password'],
    [
      'client credentials secret',
      { mode: 'oauth_client_credentials', clientId: 'c', clientSecret: LITERAL },
      'instances.dev.auth.clientSecret',
    ],
    [
      'oauth_password password',
      {
        mode: 'oauth_password',
        clientId: 'c',
        clientSecret: 'env:S',
        username: 'u',
        password: LITERAL,
      },
      'instances.dev.auth.password',
    ],
    [
      'oauth_user secret',
      { mode: 'oauth_user', clientId: 'c', clientSecret: LITERAL },
      'instances.dev.auth.clientSecret',
    ],
  ];

  it.each(inline)('rejects a literal %s as CONFIG_INLINE_SECRET', (_name, auth, path) => {
    const e = expectConfigError(minimal({}, { auth }), 'CONFIG_INLINE_SECRET', path);
    expect(e.message).toMatch(/literal secret/);
    expect(e.message).not.toContain(LITERAL);
    expect(JSON.stringify(e.issues)).not.toContain(LITERAL);
  });

  it('wins over other issues in the same config', () => {
    const e = expectConfigError(
      minimal({ credentialStore: 'vault' }, { auth: { ...basicAuth, password: LITERAL } }),
      'CONFIG_INLINE_SECRET',
    );
    expect(e.issues.length).toBeGreaterThan(1);
  });
});

describe('config schema: error messages never echo values', () => {
  const MARKER = 'MarkerValue9911';

  it('omits the input value from every issue', () => {
    const input = {
      [MARKER]: MARKER,
      defaultInstance: MARKER.toLowerCase(),
      profiles: [MARKER],
      instances: {
        dev: {
          url: `https://${MARKER}.example.org/${MARKER}`,
          environment: MARKER,
          auth: { mode: 'basic', username: `env:${MARKER}-`, password: MARKER },
          tiers: [MARKER],
          timeouts: { readMs: MARKER },
        },
      },
      credentialStore: MARKER,
      logging: { level: MARKER },
      http: { tokenHashes: [MARKER], allowedOrigins: [MARKER], allowedHosts: [MARKER] },
    };
    try {
      validateConfig(input, 'file');
      throw new Error('expected a ConfigError');
    } catch (err) {
      const e = err as ConfigError;
      expect(e).toBeInstanceOf(ConfigError);
      // The unknown key's *name* may appear; its value and all other values must not.
      const withoutKeyNames = e.message.replaceAll(`"${MARKER}"`, '');
      expect(withoutKeyNames).not.toContain(MARKER);
      expect(withoutKeyNames.toLowerCase()).not.toContain(MARKER.toLowerCase());
    }
  });
});

describe('parseInstanceUrl', () => {
  it('returns the origin and host', () => {
    expect(parseInstanceUrl(`${URL_OK}/`, false)).toEqual({
      ok: true,
      origin: URL_OK,
      host: 'example1.service-now.com',
    });
  });

  it('rejects whitespace and backslashes', () => {
    expect(parseInstanceUrl(` ${URL_OK}`, false).ok).toBe(false);
    expect(parseInstanceUrl('https://example1.service-now.com\\x', false).ok).toBe(false);
  });

  it('accepts a custom DNS name only with allowCustomDomain', () => {
    expect(parseInstanceUrl('https://snow.example.org', true).ok).toBe(true);
    expect(parseInstanceUrl('https://snow.example.org', false).ok).toBe(false);
    expect(parseInstanceUrl(`https://${'a'.repeat(64)}.example.org`, true).ok).toBe(false);
  });
});
