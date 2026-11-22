/**
 * Loads and validates configuration (SPEC §3).
 *
 * Sources, in order:
 *   1. `--config <path>` (the `configPath` option), else `SWITCHBOARD_CONFIG`: must exist.
 *   2. The OS default config file, if it exists.
 *   3. Quick-start env mode, if `SN_INSTANCE_URL` is set.
 *
 * `.env` files are read only when `--env-file <path>` is passed (`envFile`); never automatically.
 * Error messages never include configuration values.
 */
import { readFile, stat } from 'node:fs/promises';
import { parseEnv } from 'node:util';
import type * as z from 'zod/v4';
import { ConfigError, formatIssues, formatPath, type ConfigIssue } from './errors.js';
import { defaultConfigPath, defaultPathContext, type PathContext } from './paths.js';
import { configSchema, INLINE_SECRET_PARAM, type SwitchboardConfig } from './schema.js';

/** Upper bound on the config file size. Real configs are a few KiB. */
export const MAX_CONFIG_BYTES = 1024 * 1024;

/** The alias given to the single instance in env mode. */
export const ENV_MODE_ALIAS = 'default';

export interface LoadOptions {
  /** `--config <path>`. */
  readonly configPath?: string;
  /** `--env-file <path>`: entries are added to `env` without overriding variables that are already set. */
  readonly envFile?: string;
  /** Environment to read (and to extend from `envFile`). Defaults to `process.env`. */
  readonly env?: NodeJS.ProcessEnv;
  /** Overrides OS detection, for tests. */
  readonly pathContext?: PathContext;
}

export type ConfigSource =
  { readonly kind: 'file'; readonly path: string } | { readonly kind: 'env' };

export interface LoadedConfig {
  readonly config: SwitchboardConfig;
  readonly source: ConfigSource;
  /** True when `SWITCHBOARD_READ_ONLY` forced every instance to read-only. */
  readonly readOnly: boolean;
  /** Non-fatal observations worth logging at warn level. */
  readonly warnings: readonly string[];
}

export async function loadConfig(options: LoadOptions = {}): Promise<LoadedConfig> {
  const env = options.env ?? process.env;
  if (options.envFile !== undefined) await applyEnvFile(options.envFile, env);

  const pathContext = options.pathContext ?? { ...defaultPathContext(), env };
  const explicit = nonEmpty(options.configPath) ?? nonEmpty(env['SWITCHBOARD_CONFIG']);
  const warnings: string[] = [];

  let config: SwitchboardConfig;
  let source: ConfigSource;

  if (explicit !== undefined) {
    config = validateConfig(await readConfigFile(explicit), 'file');
    source = { kind: 'file', path: explicit };
  } else {
    const defaultPath = defaultConfigPath(pathContext);
    if (await isFile(defaultPath)) {
      config = validateConfig(await readConfigFile(defaultPath), 'file');
      source = { kind: 'file', path: defaultPath };
    } else if (nonEmpty(env['SN_INSTANCE_URL']) !== undefined) {
      config = validateConfig(buildEnvModeInput(env), 'env');
      source = { kind: 'env' };
    } else {
      throw new ConfigError(
        'CONFIG_NOT_FOUND',
        `No configuration found. Create ${defaultPath}, pass --config <path>, ` +
          'or set SN_INSTANCE_URL (optionally via --env-file <path>).',
      );
    }
  }

  if (source.kind === 'file' && nonEmpty(env['SN_INSTANCE_URL']) !== undefined) {
    warnings.push('SN_* environment variables are ignored because a config file is in use');
  }
  for (const [alias, instance] of Object.entries(config.instances)) {
    if (instance.environment !== 'production' && instance.production.allowTiers.length > 0) {
      warnings.push(
        `instances.${alias}.production.allowTiers has no effect on a non-production instance`,
      );
    }
  }

  const readOnly = isFlagOn(env['SWITCHBOARD_READ_ONLY']);
  if (readOnly) config = forceReadOnly(config);

  return { config, source, readOnly, warnings };
}

// ---------------------------------------------------------------------------
// Env file

async function applyEnvFile(filePath: string, env: NodeJS.ProcessEnv): Promise<void> {
  let content: string;
  try {
    content = await readFile(filePath, 'utf8');
  } catch (err) {
    throw new ConfigError(
      'CONFIG_NOT_FOUND',
      `Cannot read env file ${filePath} (${errorCode(err)})`,
    );
  }
  // Node's built-in dotenv parser (the same one behind `--env-file` and `process.loadEnvFile`).
  // Like Node's loader, variables that are already set win over the file.
  for (const [key, value] of Object.entries(parseEnv(content))) {
    if (env[key] === undefined) env[key] = value;
  }
}

// ---------------------------------------------------------------------------
// Config file

async function isFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function readConfigFile(filePath: string): Promise<unknown> {
  let buf: Buffer;
  try {
    const info = await stat(filePath);
    if (!info.isFile()) throw Object.assign(new Error('not a file'), { code: 'EISDIR' });
    if (info.size > MAX_CONFIG_BYTES) {
      throw new ConfigError(
        'CONFIG_PARSE_ERROR',
        `${filePath}: larger than ${MAX_CONFIG_BYTES} bytes`,
      );
    }
    buf = await readFile(filePath);
  } catch (err) {
    if (err instanceof ConfigError) throw err;
    throw new ConfigError(
      'CONFIG_NOT_FOUND',
      `Cannot read config file ${filePath} (${errorCode(err)})`,
    );
  }
  return parseJson(buf.toString('utf8'), filePath);
}

/**
 * Parses JSON. On failure reports only a line and column: V8's own message can
 * quote a snippet of the input, which could be a secret.
 */
export function parseJson(text: string, label: string): unknown {
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try {
    return JSON.parse(body) as unknown;
  } catch (err) {
    const where = locateJsonError(body, err instanceof Error ? err.message : '');
    throw new ConfigError('CONFIG_PARSE_ERROR', `${label}: invalid JSON${where}`);
  }
}

function locateJsonError(text: string, message: string): string {
  const lc = /line (\d+) column (\d+)/.exec(message);
  if (lc !== null) return ` at line ${lc[1]}, column ${lc[2]}`;
  const pos = /position (\d+)/.exec(message);
  if (pos !== null) {
    const before = text.slice(0, Number(pos[1]));
    const line = before.split('\n').length;
    const column = before.length - before.lastIndexOf('\n');
    return ` at line ${line}, column ${column}`;
  }
  return '';
}

// ---------------------------------------------------------------------------
// Env mode (SPEC §3.1)

/** Maps env-mode JSON paths back to the variable the user actually set. */
const ENV_MODE_VARS: ReadonlyArray<readonly [string, string]> = [
  [`instances.${ENV_MODE_ALIAS}.url`, 'SN_INSTANCE_URL'],
  [`instances.${ENV_MODE_ALIAS}.environment`, 'SN_ENVIRONMENT'],
  [`instances.${ENV_MODE_ALIAS}.auth`, 'SN_AUTH_MODE'],
  [`instances.${ENV_MODE_ALIAS}.tiers`, 'SWITCHBOARD_TIERS'],
];

/** Builds a config object from environment variables. Secrets stay as `env:` references. */
export function buildEnvModeInput(env: NodeJS.ProcessEnv): unknown {
  const mode = nonEmpty(env['SN_AUTH_MODE']) ?? 'basic';
  const auth: Record<string, unknown> = { mode };
  switch (mode) {
    case 'basic':
      auth['username'] = 'env:SN_USERNAME';
      auth['password'] = 'env:SN_PASSWORD';
      break;
    case 'oauth_password':
      auth['clientId'] = 'env:SN_CLIENT_ID';
      auth['clientSecret'] = 'env:SN_CLIENT_SECRET';
      auth['username'] = 'env:SN_USERNAME';
      auth['password'] = 'env:SN_PASSWORD';
      break;
    case 'oauth_client_credentials':
      auth['clientId'] = 'env:SN_CLIENT_ID';
      auth['clientSecret'] = 'env:SN_CLIENT_SECRET';
      break;
    case 'oauth_user':
      auth['clientId'] = 'env:SN_CLIENT_ID';
      if (nonEmpty(env['SN_CLIENT_SECRET']) !== undefined)
        auth['clientSecret'] = 'env:SN_CLIENT_SECRET';
      break;
    default:
      // Unknown mode: left for the schema to reject (reported as SN_AUTH_MODE).
      break;
  }
  const tiers = (env['SWITCHBOARD_TIERS'] ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter((t) => t !== '');
  // SPEC §3.2: only "off" turns the role filter off; any other value, or none, means on.
  const roleFilterOff = (env['SWITCHBOARD_ROLE_FILTER'] ?? '').trim().toLowerCase() === 'off';
  return {
    defaultInstance: ENV_MODE_ALIAS,
    roleFilter: roleFilterOff ? 'off' : 'on',
    instances: {
      [ENV_MODE_ALIAS]: {
        url: (env['SN_INSTANCE_URL'] ?? '').trim(),
        // Env mode assumes production unless told otherwise (SPEC §5.2).
        environment: nonEmpty(env['SN_ENVIRONMENT']) ?? 'production',
        auth,
        tiers,
      },
    },
  };
}

// ---------------------------------------------------------------------------
// Validation

export function validateConfig(input: unknown, mode: 'file' | 'env'): SwitchboardConfig {
  const result = configSchema.safeParse(input);
  if (result.success) return result.data;

  const issues = flattenIssues(result.error.issues).map((issue) =>
    mode === 'env' ? toEnvModeIssue(issue) : issue,
  );
  const inline = result.error.issues.some(hasInlineSecretParam);
  const code = inline ? 'CONFIG_INLINE_SECRET' : 'CONFIG_INVALID';
  const heading = inline
    ? 'Configuration contains a literal secret. Secret fields must be env:<VAR> or keychain:<account> references.'
    : 'Configuration is invalid.';
  throw new ConfigError(code, `${heading}\n${formatIssues(issues)}`, issues);
}

type ZodIssue = z.core.$ZodIssue;

function hasInlineSecretParam(issue: ZodIssue): boolean {
  return issue.code === 'custom' && issue.params?.[INLINE_SECRET_PARAM] === true;
}

/** Converts zod issues to path + message pairs. Never copies `input`. */
function flattenIssues(
  issues: readonly ZodIssue[],
  prefix: readonly PropertyKey[] = [],
): ConfigIssue[] {
  const out: ConfigIssue[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_key') {
      out.push(...flattenIssues(issue.issues, path));
    } else {
      out.push({ path: formatPath(path), message: issue.message });
    }
  }
  return out;
}

function toEnvModeIssue(issue: ConfigIssue): ConfigIssue {
  for (const [prefix, variable] of ENV_MODE_VARS) {
    if (
      issue.path === prefix ||
      issue.path.startsWith(`${prefix}.`) ||
      issue.path.startsWith(`${prefix}[`)
    ) {
      return { path: variable, message: issue.message };
    }
  }
  return issue;
}

// ---------------------------------------------------------------------------
// Kill switch

/** Unset, empty, `0`, `false`, `no` and `off` mean off; anything else means on (fail safe). */
export function isFlagOn(value: string | undefined): boolean {
  if (value === undefined) return false;
  const v = value.trim().toLowerCase();
  return !(v === '' || v === '0' || v === 'false' || v === 'no' || v === 'off');
}

function forceReadOnly(config: SwitchboardConfig): SwitchboardConfig {
  const instances = Object.fromEntries(
    Object.entries(config.instances).map(([alias, instance]) => [
      alias,
      { ...instance, tiers: [], production: { ...instance.production, allowTiers: [] } },
    ]),
  );
  return { ...config, instances };
}

// ---------------------------------------------------------------------------
// Helpers

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

function errorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unreadable';
}
