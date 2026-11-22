/**
 * Shared CLI plumbing: load the config, pick one instance by alias, open the credential store,
 * and build the `AuthContext` the auth modules need.
 */
import type { Dispatcher } from 'undici';
import type { AuthContext } from '../auth/oauth-common.js';
import {
  openCredentialStore,
  type CredentialStore,
  type OpenStoreOptions,
} from '../auth/credential-store.js';
import { ConfigError } from '../config/errors.js';
import { loadConfig, type LoadedConfig } from '../config/load.js';
import { credentialsPath, type PathContext } from '../config/paths.js';
import type { SwitchboardConfig } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';

export type InstanceConfig = SwitchboardConfig['instances'][string];

/** Options every instance command accepts. */
export interface ConfigFlags {
  readonly config?: string;
  readonly envFile?: string;
}

/** Things tests (and later commands) inject. */
export interface CliEnvironment {
  readonly env?: NodeJS.ProcessEnv;
  readonly pathContext?: PathContext;
  readonly loadKeyring?: OpenStoreOptions['loadKeyring'];
  readonly dispatcher?: Dispatcher;
}

export interface LoadedInstance {
  readonly loaded: LoadedConfig;
  readonly alias: string;
  readonly instance: InstanceConfig;
  readonly store: CredentialStore;
  /** Why `credentialStore: auto` fell back to the file store, if it did. */
  readonly storeFallbackReason?: string;
}

export async function loadInstance(
  alias: string,
  flags: ConfigFlags,
  cli: CliEnvironment,
): Promise<LoadedInstance> {
  const loaded = await loadConfig({
    ...(flags.config === undefined ? {} : { configPath: flags.config }),
    ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
    ...(cli.env === undefined ? {} : { env: cli.env }),
    ...(cli.pathContext === undefined ? {} : { pathContext: cli.pathContext }),
  });
  const instance = loaded.config.instances[alias];
  if (instance === undefined) {
    const known = Object.keys(loaded.config.instances).sort().join(', ');
    throw new ConfigError('CONFIG_INVALID', `Unknown instance "${alias}". Configured: ${known}`);
  }
  const opened = await openCredentialStore(loaded.config.credentialStore, {
    filePath: credentialsPath(cli.pathContext),
    ...(cli.loadKeyring === undefined ? {} : { loadKeyring: cli.loadKeyring }),
    ...(cli.pathContext === undefined ? {} : { platform: cli.pathContext.platform }),
  });
  return {
    loaded,
    alias,
    instance,
    store: opened.store,
    ...(opened.fallbackReason === undefined ? {} : { storeFallbackReason: opened.fallbackReason }),
  };
}

export function authContextFor(
  li: LoadedInstance,
  logger: Logger,
  dispatcher?: Dispatcher,
): AuthContext & { readonly store: CredentialStore } {
  return {
    alias: li.alias,
    origin: li.instance.url,
    environment: li.instance.environment,
    timeouts: li.instance.timeouts,
    store: li.store,
    logger,
    ...(dispatcher === undefined ? {} : { dispatcher }),
  };
}
