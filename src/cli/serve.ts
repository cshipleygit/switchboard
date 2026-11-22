/**
 * `switchboard serve` (and `switchboard` with no subcommand), SPEC §13 and §2.4.
 *
 * Loads the config, opens the credential store, builds the runtime, reads the identity's roles
 * (SPEC §4.5, at most 5 s), filters the tools (SPEC §2.5) and serves them over stdio. stdout is
 * the MCP channel: nothing else may write to it, so every message here goes to the logger
 * (stderr). The HTTP transport arrives in M9.
 */
import type { Transport } from '@modelcontextprotocol/server';
import { openCredentialStore, type OpenStoreOptions } from '../auth/credential-store.js';
import { ConfigError } from '../config/errors.js';
import { loadConfig } from '../config/load.js';
import { credentialsPath, type PathContext } from '../config/paths.js';
import { PROFILES, type Profile } from '../config/schema.js';
import { LOG_LEVELS, createLogger, type LogLevel, type Logger } from '../logging/logger.js';
import { buildRegistry, createServerFactory } from '../server/create-server.js';
import { discoverRoles } from '../server/roles.js';
import { createRuntime, type ClientFactory, type ServerRuntime } from '../server/runtime.js';
import { startStdio } from '../server/stdio.js';
import type { ToolDefinition } from '../server/define-tool.js';
import { ALL_TOOLS } from '../tools/index.js';
import { VERSION } from '../version.js';

export interface ServeFlags {
  readonly config?: string;
  readonly envFile?: string;
  readonly transport?: string;
  readonly profile?: string;
  readonly readOnly?: boolean;
  readonly allowProductionElevated?: boolean;
  readonly logLevel?: string;
}

export interface ServeDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly pathContext?: PathContext;
  readonly loadKeyring?: OpenStoreOptions['loadKeyring'];
  /** Where logs go. Defaults to stderr. */
  readonly logStream?: { write(chunk: string): unknown };
  readonly logger?: Logger;
  readonly clientFactory?: ClientFactory;
  /** Tests pass an in-memory transport. */
  readonly transport?: Transport;
  readonly tools?: readonly ToolDefinition[];
  readonly roleBudgetMs?: number;
}

export interface ServeHandle {
  readonly runtime: ServerRuntime;
  close(): Promise<void>;
}

function parseProfiles(value: string | undefined): readonly Profile[] | undefined {
  if (value === undefined) return undefined;
  const names = value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
  const bad = names.filter((p) => !(PROFILES as readonly string[]).includes(p));
  if (names.length === 0 || bad.length > 0) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `--profile must be a comma list of: ${PROFILES.join(', ')}`,
    );
  }
  return [...new Set(names as Profile[])];
}

function parseLogLevel(value: string | undefined): LogLevel | undefined {
  if (value === undefined) return undefined;
  if (!(LOG_LEVELS as readonly string[]).includes(value)) {
    throw new ConfigError('CONFIG_INVALID', `--log-level must be one of: ${LOG_LEVELS.join(', ')}`);
  }
  return value as LogLevel;
}

export async function runServe(flags: ServeFlags, deps: ServeDeps = {}): Promise<ServeHandle> {
  const transport = flags.transport ?? 'stdio';
  if (transport !== 'stdio') {
    throw new ConfigError(
      'CONFIG_INVALID',
      transport === 'http'
        ? '--transport http is not available yet (it arrives with the HTTP transport milestone)'
        : '--transport must be stdio or http',
    );
  }
  const profiles = parseProfiles(flags.profile);
  const logLevel = parseLogLevel(flags.logLevel);

  // --read-only is the same kill switch as SWITCHBOARD_READ_ONLY (SPEC §3.2).
  const env = deps.env ?? process.env;
  if (flags.readOnly === true) env['SWITCHBOARD_READ_ONLY'] = '1';

  const loaded = await loadConfig({
    ...(flags.config === undefined ? {} : { configPath: flags.config }),
    ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
    env,
    ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
  });

  const logger =
    deps.logger ??
    createLogger({
      level: logLevel ?? loaded.config.logging.level,
      file: loaded.config.logging.file,
      ...(deps.logStream === undefined ? {} : { stream: deps.logStream }),
    });
  for (const w of loaded.warnings) logger.warn(w);

  const opened = await openCredentialStore(loaded.config.credentialStore, {
    filePath: credentialsPath(deps.pathContext),
    ...(deps.loadKeyring === undefined ? {} : { loadKeyring: deps.loadKeyring }),
    ...(deps.pathContext === undefined ? {} : { platform: deps.pathContext.platform }),
  });
  if (opened.fallbackReason !== undefined) {
    logger.warn('credential store fell back to the file store', { reason: opened.fallbackReason });
  }

  const runtime = createRuntime({
    loaded,
    logger,
    allowProductionElevated: flags.allowProductionElevated === true,
    ...(profiles === undefined ? {} : { profiles }),
    ...(deps.clientFactory === undefined ? {} : { clientFactory: deps.clientFactory }),
    store: opened.store,
    env,
  });

  await discoverRoles(runtime, {
    ...(deps.roleBudgetMs === undefined ? {} : { budgetMs: deps.roleBudgetMs }),
  });
  const registry = buildRegistry(deps.tools ?? ALL_TOOLS, runtime);
  runtime.setHiddenTools(registry.hidden);

  const handle = startStdio(createServerFactory(registry, runtime), {
    logger,
    ...(deps.transport === undefined ? {} : { transport: deps.transport }),
  });
  logger.info('switchboard serving on stdio', {
    version: VERSION,
    instances: runtime.instances.length,
    tools: registry.visible.length,
    hidden: registry.hidden.length,
    profiles: runtime.profiles,
    readOnly: runtime.readOnly,
  });
  return {
    runtime,
    close: async () => {
      await handle.close();
      logger.close();
    },
  };
}
