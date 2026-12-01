/**
 * `switchboard serve` (and `switchboard` with no subcommand), SPEC §13 and §2.4.
 *
 * Loads the config, opens the credential store, builds the runtime, reads the identity's roles
 * (SPEC §4.5, at most 5 s), filters the tools (SPEC §2.5) and serves them over stdio or
 * Streamable HTTP (`--transport http`, SPEC §2.4). On stdio, stdout is the MCP channel: nothing
 * else may write to it, so every message here goes to the logger (stderr).
 */
import { readFile } from 'node:fs/promises';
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
import { checkHttpOptions, startHttp, type HttpTls } from '../server/http.js';
import { DEFAULT_HTTP_HOST, DEFAULT_HTTP_PATH, DEFAULT_HTTP_PORT } from '../server/http-guards.js';
import type { ToolDefinition } from '../server/define-tool.js';
import { startTelemetry, type OtelModules } from '../telemetry/export.js';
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
  readonly host?: string;
  readonly port?: string;
  readonly path?: string;
  readonly allowRemote?: boolean;
  readonly tlsCert?: string;
  readonly tlsKey?: string;
  readonly behindProxy?: boolean;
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
  /** Stand-ins for the optional OpenTelemetry packages (tests). */
  readonly loadOtel?: () => Promise<OtelModules>;
}

export interface ServeHandle {
  readonly runtime: ServerRuntime;
  /** The endpoint, when serving over HTTP. */
  readonly url?: string;
  close(): Promise<void>;
}

const HTTP_ONLY_FLAGS = [
  'host',
  'port',
  'path',
  'allowRemote',
  'tlsCert',
  'tlsKey',
  'behindProxy',
] as const;

function parsePort(value: string | undefined): number {
  if (value === undefined) return DEFAULT_HTTP_PORT;
  if (!/^\d{1,5}$/.test(value) || Number(value) > 65535) {
    throw new ConfigError('CONFIG_INVALID', '--port must be an integer from 0 to 65535');
  }
  return Number(value);
}

async function readTls(flags: ServeFlags): Promise<HttpTls | undefined> {
  if (flags.tlsCert === undefined && flags.tlsKey === undefined) return undefined;
  if (flags.tlsCert === undefined || flags.tlsKey === undefined) {
    throw new ConfigError('CONFIG_INVALID', '--tls-cert and --tls-key must be given together');
  }
  const read = async (file: string, flag: string) => {
    try {
      return await readFile(file);
    } catch {
      throw new ConfigError('CONFIG_NOT_FOUND', `Cannot read the ${flag} file ${file}`);
    }
  };
  return {
    cert: await read(flags.tlsCert, '--tls-cert'),
    key: await read(flags.tlsKey, '--tls-key'),
  };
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
  if (transport !== 'stdio' && transport !== 'http') {
    throw new ConfigError('CONFIG_INVALID', '--transport must be stdio or http');
  }
  if (transport === 'stdio') {
    const stray = HTTP_ONLY_FLAGS.filter((f) => flags[f] !== undefined && flags[f] !== false);
    if (stray.length > 0) {
      throw new ConfigError('CONFIG_INVALID', 'HTTP options need --transport http');
    }
  }
  const port = transport === 'http' ? parsePort(flags.port) : 0;
  const tls = transport === 'http' ? await readTls(flags) : undefined;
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

  // Fail on the SPEC §2.4 bind rules before contacting any instance.
  const httpOptions =
    transport === 'http'
      ? {
          host: flags.host ?? DEFAULT_HTTP_HOST,
          port,
          path: flags.path ?? DEFAULT_HTTP_PATH,
          tokenHashes: loaded.config.http.tokenHashes,
          allowedOrigins: loaded.config.http.allowedOrigins,
          allowedHosts: loaded.config.http.allowedHosts,
          allowRemote: flags.allowRemote === true,
          behindProxy: flags.behindProxy === true,
          ...(tls === undefined ? {} : { tls }),
        }
      : undefined;
  if (httpOptions !== undefined) checkHttpOptions(httpOptions);

  const logger =
    deps.logger ??
    createLogger({
      level: logLevel ?? loaded.config.logging.level,
      file: loaded.config.logging.file,
      ...(deps.logStream === undefined ? {} : { stream: deps.logStream }),
    });
  for (const w of loaded.warnings) logger.warn(w);

  // SPEC §12.4: opt-in trace export; with nothing configured no exporter is loaded.
  const telemetry = await startTelemetry({
    config: loaded.config.telemetry,
    env,
    logger,
    ...(deps.loadOtel === undefined ? {} : { load: deps.loadOtel }),
  });
  if (telemetry.exporting) {
    // Flush queued spans when the process runs out of work (stdin closed, HTTP server closed).
    process.once('beforeExit', () => void telemetry.shutdown());
  }
  const stop = async (): Promise<void> => {
    await telemetry.shutdown();
    logger.close();
  };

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

  const factory = createServerFactory(registry, runtime);
  const summary = {
    version: VERSION,
    instances: runtime.instances.length,
    tools: registry.visible.length,
    hidden: registry.hidden.length,
    profiles: runtime.profiles,
    readOnly: runtime.readOnly,
  };

  if (httpOptions !== undefined) {
    let http;
    try {
      http = await startHttp(factory, { ...httpOptions, logger });
    } catch (err) {
      await stop();
      throw err;
    }
    logger.info('switchboard serving on http', { ...summary, url: http.url });
    return {
      runtime,
      url: http.url,
      close: async () => {
        await http.close();
        await stop();
      },
    };
  }

  const handle = startStdio(factory, {
    logger,
    ...(deps.transport === undefined ? {} : { transport: deps.transport }),
  });
  logger.info('switchboard serving on stdio', summary);
  return {
    runtime,
    close: async () => {
      await handle.close();
      await stop();
    },
  };
}
