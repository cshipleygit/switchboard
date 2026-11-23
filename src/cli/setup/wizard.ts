/**
 * `switchboard setup` (SPEC §13.1): an interactive wizard that adds one instance to the switchboard
 * config file, runs the doctor for it, and offers to write the MCP client configs.
 *
 * It only writes files, and only after showing what it will write and asking: the switchboard
 * config, and the client config files. It never runs other programs. Secrets go to the keychain
 * (masked input) or stay in environment variables the user names; no secret value is ever echoed
 * or written to a file, and the client configs hold only the config path.
 */
import { randomBytes } from 'node:crypto';
import { copyFile, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { openCredentialStore, type CredentialStore } from '../../auth/credential-store.js';
import { ConfigError } from '../../config/errors.js';
import { parseJson, validateConfig } from '../../config/load.js';
import { credentialsPath, defaultConfigPath, defaultPathContext } from '../../config/paths.js';
import type { PathContext } from '../../config/paths.js';
import {
  AUTH_MODES,
  ENVIRONMENTS,
  PROFILES,
  TIERS,
  parseInstanceUrl,
  type AuthMode,
  type Environment,
  type OptInTier,
  type Profile,
} from '../../config/schema.js';
import { includedByProfiles, type ToolDescriptor } from '../../permissions/profiles.js';
import { ALL_TOOLS } from '../../tools/index.js';
import type { CliEnvironment } from '../instance.js';
import type { CliIo } from '../io.js';
import { CLIENTS, COPILOT_TOOL_LIMIT, SERVER_NAME } from './clients/index.js';
import type { ClientTarget } from './clients/index.js';
import { applyMerge, planMerge, stamp } from './merge.js';
import type { Prompter } from './prompter.js';

type Json = Record<string, unknown>;

export interface WizardDeps extends CliEnvironment {
  readonly io: CliIo;
  readonly prompter: Prompter;
  /** Project folder for project-scope client files. */
  readonly cwd?: string;
  /** `--config <path>`: where the switchboard config lives. */
  readonly configPath?: string;
  /** Runs the doctor for the new instance (read-only). Tests leave it out. */
  readonly runDoctor?: (alias: string, configPath: string) => Promise<number>;
  readonly now?: () => Date;
  readonly tools?: readonly ToolDescriptor[];
}

const ALIAS = /^[a-z][a-z0-9_-]{0,31}$/;
const OPT_IN: readonly OptInTier[] = TIERS.filter((t): t is OptInTier => t !== 'read');

const AUTH_LABELS: Record<AuthMode, string> = {
  basic: 'basic: a dedicated integration user and password (simplest; shared identity)',
  oauth_password: 'oauth_password: OAuth with a client id/secret plus user and password (shared)',
  oauth_client_credentials: 'oauth_client_credentials: OAuth client credentials (shared identity)',
  oauth_user: 'oauth_user: each person signs in in their browser (`switchboard login`)',
};

/** `env:NAME` is built from a variable name the user types; keep it a plain identifier. */
function envName(value: string): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(value)) {
    throw new ConfigError('CONFIG_INVALID', `"${value}" is not a valid environment variable name`);
  }
  return value;
}

interface AuthAnswers {
  readonly auth: Json;
  /** Environment variables the user must set, by name. */
  readonly envVars: string[];
}

async function askAuth(
  alias: string,
  mode: AuthMode,
  deps: WizardDeps,
  store: () => Promise<CredentialStore>,
): Promise<AuthAnswers> {
  const p = deps.prompter;
  const auth: Json = { mode };
  const envVars: string[] = [];

  const needsSecrets = mode !== 'oauth_user';
  let where: 'env' | 'keychain' = 'env';
  if (needsSecrets) {
    where = await p.choose('Where should the secrets live?', [
      { value: 'env', label: 'environment variables (you set them; their names go in the config)' },
      { value: 'keychain', label: 'the OS keychain (you type them now, masked)' },
    ] as const);
  }

  /** A non-secret identifier: literal, or an env reference when secrets are in env vars. */
  const identifier = async (field: string, question: string, defaultVar: string): Promise<void> => {
    if (where === 'env') {
      const name = envName(
        await p.ask(`${question}: environment variable name`, { default: defaultVar }),
      );
      auth[field] = `env:${name}`;
      envVars.push(name);
    } else {
      auth[field] = await p.ask(question);
    }
  };
  const secret = async (field: string, question: string, defaultVar: string): Promise<void> => {
    if (where === 'env') {
      const name = envName(
        await p.ask(`${question}: environment variable name`, { default: defaultVar }),
      );
      auth[field] = `env:${name}`;
      envVars.push(name);
    } else {
      const value = await p.ask(question, { secret: true });
      if (value === '') throw new ConfigError('CONFIG_INVALID', `${question} must not be empty`);
      const account = `${alias}-${field}`;
      await (await store()).set(account, value);
      auth[field] = `keychain:${account}`;
    }
  };

  switch (mode) {
    case 'basic':
      await identifier('username', 'Integration user name', 'SN_USERNAME');
      await secret('password', 'Password', 'SN_PASSWORD');
      break;
    case 'oauth_password':
      await identifier('clientId', 'OAuth client id', 'SN_CLIENT_ID');
      await secret('clientSecret', 'OAuth client secret', 'SN_CLIENT_SECRET');
      await identifier('username', 'Integration user name', 'SN_USERNAME');
      await secret('password', 'Password', 'SN_PASSWORD');
      break;
    case 'oauth_client_credentials':
      await identifier('clientId', 'OAuth client id', 'SN_CLIENT_ID');
      await secret('clientSecret', 'OAuth client secret', 'SN_CLIENT_SECRET');
      break;
    case 'oauth_user': {
      const clientId = await p.ask('OAuth client id (not a secret)');
      auth['clientId'] = clientId;
      break;
    }
  }
  return { auth, envVars };
}

/** Reads the existing config as raw JSON, or `undefined` when there is no file. */
async function readRawConfig(file: string): Promise<Json | undefined> {
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (err) {
    if ((err as { code?: unknown }).code === 'ENOENT') return undefined;
    throw new ConfigError('CONFIG_NOT_FOUND', `Cannot read ${file}`);
  }
  const raw = parseJson(text, file);
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new ConfigError('CONFIG_INVALID', `${file}: the top level must be an object`);
  }
  return raw as Json;
}

async function writeConfigFile(
  file: string,
  raw: Json,
  existed: boolean,
  now: Date,
  platform: NodeJS.Platform,
): Promise<string | undefined> {
  await mkdir(path.dirname(file), { recursive: true });
  let backup: string | undefined;
  if (existed) {
    backup = `${file}.bak-${stamp(now)}`;
    await copyFile(file, backup);
  }
  const tmp = path.join(path.dirname(file), `.config.${randomBytes(6).toString('hex')}.tmp`);
  try {
    await writeFile(tmp, `${JSON.stringify(raw, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
      ...(platform === 'win32' ? {} : { mode: 0o644 }),
    });
    await rename(tmp, file);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  return backup;
}

function toolCount(profile: Profile, tools: WizardDeps['tools']): number {
  return (tools ?? ALL_TOOLS).filter((t) => includedByProfiles(t, [profile])).length;
}

/** Runs the wizard. Returns the exit code. */
export async function runSetup(deps: WizardDeps): Promise<number> {
  const { io, prompter: p } = deps;
  const pathContext: PathContext = deps.pathContext ?? defaultPathContext();
  const now = deps.now ?? (() => new Date());
  const cwd = deps.cwd ?? process.cwd();

  io.out('switchboard setup\n');
  io.out(
    'This adds one ServiceNow instance to your switchboard config and can write MCP client configs.\n' +
      'Nothing is written until you confirm. Secrets never go into the client files.\n\n',
  );

  // --- Where the config lives, and what is already in it.
  const configFile =
    deps.configPath ??
    (deps.env ?? process.env)['SWITCHBOARD_CONFIG'] ??
    defaultConfigPath(pathContext);
  const existing = await readRawConfig(configFile);
  if (existing !== undefined) io.out(`Adding to the existing config: ${configFile}\n`);
  else io.out(`A new config will be created: ${configFile}\n`);
  const existingInstances =
    existing !== undefined &&
    typeof existing['instances'] === 'object' &&
    existing['instances'] !== null
      ? (existing['instances'] as Json)
      : {};

  // --- 1. Instance, URL, environment, auth.
  let alias: string;
  for (;;) {
    alias = await p.ask('Instance alias (letters, digits, - and _)', { default: 'dev' });
    if (!ALIAS.test(alias)) io.out('The alias must match ^[a-z][a-z0-9_-]{0,31}$.\n');
    else if (Object.hasOwn(existingInstances, alias))
      io.out(`"${alias}" already exists in the config.\n`);
    else break;
  }

  let url: string;
  let allowCustomDomain = false;
  for (;;) {
    const raw = await p.ask('Instance URL (https://<name>.service-now.com)');
    let parsed = parseInstanceUrl(raw, false);
    if (!parsed.ok && !/[\s?#@\\]/.test(raw) && parseInstanceUrl(raw, true).ok) {
      if (
        await p.confirm(
          'That is not a service-now.com host. Is it a custom domain for your instance?',
          false,
        )
      ) {
        allowCustomDomain = true;
        parsed = parseInstanceUrl(raw, true);
      }
    }
    if (parsed.ok) {
      url = parsed.origin;
      break;
    }
    io.out(`The URL ${parsed.message}.\n`);
  }

  const looksLikeDev = /dev/i.test(new URL(url).hostname);
  const environment: Environment = await p.choose(
    looksLikeDev
      ? 'Which environment is this?'
      : 'Which environment is this? The URL does not look like a dev instance, so production is suggested.',
    ENVIRONMENTS.map((e) => ({
      value: e,
      label: e === 'production' && !looksLikeDev ? 'production (suggested)' : e,
    })),
    looksLikeDev ? {} : { default: 'production' },
  );

  const mode: AuthMode = await p.choose(
    'How should switchboard sign in?',
    AUTH_MODES.map((m) => ({ value: m, label: AUTH_LABELS[m] })),
  );

  let storePromise: Promise<CredentialStore> | undefined;
  const store = (): Promise<CredentialStore> =>
    (storePromise ??= openCredentialStore('auto', {
      filePath: credentialsPath(pathContext),
      ...(deps.loadKeyring === undefined ? {} : { loadKeyring: deps.loadKeyring }),
      platform: pathContext.platform,
    }).then((o) => {
      if (o.store.kind === 'file') {
        io.out(
          'Note: the OS keychain is not available, so secrets go to the credentials file (not encrypted).\n',
        );
      }
      return o.store;
    }));
  const { auth, envVars } = await askAuth(alias, mode, deps, store);

  // --- 2. Tiers and profile.
  if (environment === 'production') {
    io.out(
      '\nWARNING: this is a production instance. A tier must be enabled here AND allowed for production,\n' +
        'and tiers that can run code (elevated, ai, atf) also need --allow-production-elevated at startup.\n' +
        'Every non-read call asks for confirmation.\n',
    );
  }
  const tiers = await p.chooseMany(
    '\nWhich tiers should be enabled on this instance? (read is always on; none is the safe choice)',
    OPT_IN.map((t) => ({ value: t, label: t })),
  );
  let allowTiers: OptInTier[] = [];
  if (environment === 'production' && tiers.length > 0) {
    allowTiers = await p.chooseMany(
      'Which of those may be used on production?',
      tiers.map((t) => ({ value: t, label: t })),
    );
  }
  const profile: Profile = await p.choose(
    'Which tool profile?',
    PROFILES.map((pr) => ({
      value: pr,
      label: `${pr} (${String(toolCount(pr, deps.tools))} tools before tier and role filtering)`,
    })),
    { default: 'standard' },
  );

  // --- Build, validate, confirm, write the switchboard config.
  const instanceJson: Json = {
    url,
    environment,
    auth,
    ...(tiers.length > 0 ? { tiers } : {}),
    ...(allowTiers.length > 0 ? { production: { allowTiers } } : {}),
    ...(allowCustomDomain ? { allowCustomDomain: true } : {}),
  };
  const next: Json =
    existing === undefined ? { profiles: [profile], instances: {} } : { ...existing };
  next['instances'] = { ...existingInstances, [alias]: instanceJson };
  if (existing !== undefined && next['defaultInstance'] === undefined) {
    const others = Object.keys(existingInstances);
    if (others.length === 1) next['defaultInstance'] = others[0];
    else if (others.length > 1) {
      next['defaultInstance'] = await p.choose(
        'Which instance should be the default?',
        [...others, alias].sort().map((a) => ({ value: a, label: a })),
      );
    }
  }
  validateConfig(next, 'file'); // throws with JSON paths if something is off

  io.out(
    `\nThis instance entry will be written to ${configFile}:\n${JSON.stringify({ [alias]: instanceJson }, null, 2)}\n`,
  );
  if (!(await p.confirm('Write it?', true))) {
    io.out('Nothing written.\n');
    return 0;
  }
  const backup = await writeConfigFile(
    configFile,
    next,
    existing !== undefined,
    now(),
    pathContext.platform,
  );
  io.out(`Wrote ${configFile}.\n`);
  if (backup !== undefined) io.out(`Backup of the previous file: ${backup}\n`);
  if (envVars.length > 0) {
    io.out(
      `Set these environment variables wherever the server starts (values are never shown here): ${[...new Set(envVars)].join(', ')}\n`,
    );
  }
  if (mode === 'oauth_user') io.out(`Sign in with: switchboard login ${alias}\n`);

  // --- 3. Doctor.
  if (deps.runDoctor !== undefined) {
    io.out('\nRunning the doctor for the new instance (read-only)...\n');
    await deps.runDoctor(alias, configFile);
  }

  // --- 4. Client configs.
  const ctx = { cwd, pathContext };
  for (const client of CLIENTS) {
    io.out('\n');
    if (!(await p.confirm(`Write MCP client config for ${client.label}?`, false))) continue;
    const all = client.targets(ctx);
    const scopes = [...new Set(all.map((t) => t.scope))];
    const scope =
      scopes.length === 1
        ? (scopes[0] as ClientTarget['scope'])
        : await p.choose(
            'Project or user scope? (project is shared with the folder; user is just you)',
            [
              { value: 'project', label: `project (${cwd})` },
              { value: 'user', label: 'user (your home folder)' },
            ] as const,
          );
    const inScope = all.filter((t) => t.scope === scope);
    let target = inScope[0] as ClientTarget;
    if (inScope.length > 1) {
      const id = await p.choose(
        'Which VS Code agent harness?',
        inScope.map((t) => ({ value: t.id, label: t.label })),
        { default: target.id },
      );
      target = inScope.find((t) => t.id === id) ?? target;
    }
    await writeClient(
      target,
      { profile, configPath: configFile, platform: pathContext.platform },
      deps,
      now(),
    );
    if (client.id === 'vscode') {
      const n = toolCount(profile, deps.tools);
      io.out(
        `Note: profile "${profile}" has up to ${String(n)} tools. Copilot allows ${String(COPILOT_TOOL_LIMIT)} tools per chat request in total, across all servers` +
          `${n > COPILOT_TOOL_LIMIT / 2 ? '; consider a smaller profile' : ''}.\n`,
      );
    }
  }
  io.out('\nSetup finished.\n');
  return 0;
}

async function writeClient(
  target: ClientTarget,
  spec: { profile: string; configPath: string; platform: NodeJS.Platform },
  deps: WizardDeps,
  now: Date,
): Promise<void> {
  const { io, prompter: p } = deps;
  const plan = await planMerge(target.path, target.key, SERVER_NAME, target.entry(spec));
  io.out(
    `\nTarget: ${target.label}\nFile:   ${plan.filePath}${plan.fileExists ? '' : ' (will be created)'}\n`,
  );
  for (const note of target.notes) io.out(`Note:   ${note}\n`);
  io.out(`This will be merged (other entries in the file are kept):\n${plan.snippet}\n`);
  if (plan.replaces)
    io.out(`An entry named "${SERVER_NAME}" already exists and will be replaced.\n`);
  if (!(await p.confirm('Write this file?', false))) {
    io.out('Skipped.\n');
    return;
  }
  const result = await applyMerge(plan, now, spec.platform);
  io.out(`Wrote ${plan.filePath}.\n`);
  if (result.backupPath !== undefined) io.out(`Backup of the original: ${result.backupPath}\n`);
}
