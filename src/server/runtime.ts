/**
 * Everything a running server holds for its lifetime: the loaded config, one runtime per
 * instance (tier state, lazily built ServiceNow client, startup role state), the confirmation
 * service and the logger. Built once by `switchboard serve`; tools read it through `ToolContext`.
 */
import type { CredentialStore } from '../auth/credential-store.js';
import { createAuthProvider } from '../auth/provider.js';
import type { LoadedConfig } from '../config/load.js';
import type { Environment, InstanceConfig, Profile, SwitchboardConfig } from '../config/schema.js';
import { SecretResolver, resolveAuth } from '../config/secrets.js';
import type { Logger } from '../logging/logger.js';
import { ConfirmationService } from '../permissions/confirm.js';
import type { HiddenTool } from '../permissions/profiles.js';
import { unknownRoles, type RoleState } from '../permissions/roles.js';
import { resolveAllTierStates, type InstanceTierState } from '../permissions/tiers.js';
import { SnClient } from '../sn/client.js';
import { SnError } from '../sn/errors.js';

export type Identity = 'shared' | 'per-user';

/** Builds the ServiceNow client for one instance. Tests inject their own. */
export type ClientFactory = (alias: string, instance: InstanceConfig) => Promise<SnClient>;

export interface InstanceRuntime {
  readonly alias: string;
  readonly config: InstanceConfig;
  readonly environment: Environment;
  readonly production: boolean;
  /** `per-user` only for `oauth_user` (SPEC §4.4). */
  readonly identity: Identity;
  readonly tierState: InstanceTierState;
  /** The instance's client, built on first use. A failure is cached and rethrown. */
  client(): Promise<SnClient>;
  /** The startup role lookup's result (SPEC §4.5). Unknown until discovery has run. */
  readonly roles: RoleState;
}

export interface ServerRuntime {
  readonly config: SwitchboardConfig;
  readonly configSource: 'file' | 'env';
  /** `SWITCHBOARD_READ_ONLY` or `--read-only` forced every instance to read-only. */
  readonly readOnly: boolean;
  readonly allowProductionElevated: boolean;
  readonly profiles: readonly Profile[];
  readonly defaultInstance: string;
  /** Sorted by alias. */
  readonly instances: readonly InstanceRuntime[];
  readonly confirmations: ConfirmationService;
  readonly logger: Logger;
  /** Throws `INSTANCE_UNKNOWN` for an alias that isn't configured. */
  instance(alias?: string): InstanceRuntime;
  /** Records the startup role lookup (SPEC §4.5). Called once, before tools are registered. */
  setRoleStates(states: ReadonlyMap<string, RoleState>): void;
  /** Tools the registration filter left out, and why (for permissions_describe). */
  readonly hiddenTools: readonly HiddenTool[];
  setHiddenTools(hidden: readonly HiddenTool[]): void;
}

export interface RuntimeOptions {
  readonly loaded: LoadedConfig;
  readonly logger: Logger;
  readonly allowProductionElevated?: boolean;
  /** `--profile`; defaults to the config's `profiles`. */
  readonly profiles?: readonly Profile[];
  readonly clientFactory?: ClientFactory;
  /** Credential store for `keychain:` references and refresh tokens. */
  readonly store?: CredentialStore;
  readonly env?: NodeJS.ProcessEnv;
  readonly confirmations?: ConfirmationService;
}

export function identityOf(instance: InstanceConfig): Identity {
  return instance.auth.mode === 'oauth_user' ? 'per-user' : 'shared';
}

/** The default client factory: resolve secret references, build the auth provider and client. */
export function defaultClientFactory(
  logger: Logger,
  store: CredentialStore | undefined,
  env: NodeJS.ProcessEnv | undefined,
): ClientFactory {
  const resolver = new SecretResolver({
    ...(env === undefined ? {} : { env }),
    ...(store === undefined ? {} : { keychain: store }),
  });
  return async (alias, instance) => {
    const auth = await resolveAuth(instance.auth, alias, resolver);
    const log = logger.child({ instance: alias });
    const provider = createAuthProvider(auth, {
      alias,
      origin: instance.url,
      environment: instance.environment,
      timeouts: instance.timeouts,
      logger: log,
      ...(store === undefined ? {} : { store }),
    });
    return new SnClient({
      alias,
      origin: instance.url,
      environment: instance.environment,
      auth: provider,
      timeouts: instance.timeouts,
      logger: log,
    });
  };
}

export function createRuntime(options: RuntimeOptions): ServerRuntime {
  const { loaded, logger } = options;
  const config = loaded.config;
  const allowProductionElevated = options.allowProductionElevated ?? false;
  const factory = options.clientFactory ?? defaultClientFactory(logger, options.store, options.env);
  const tierStates = resolveAllTierStates(config.instances, {
    allowProductionElevated,
    readOnly: loaded.readOnly,
    configSource: loaded.source.kind,
  });

  let roleStates: ReadonlyMap<string, RoleState> = new Map();
  let hiddenTools: readonly HiddenTool[] = [];
  const notYet = unknownRoles('error');

  const instances: InstanceRuntime[] = Object.keys(config.instances)
    .sort()
    .map((alias) => {
      const instance = config.instances[alias] as InstanceConfig;
      let client: Promise<SnClient> | undefined;
      return {
        alias,
        config: instance,
        environment: instance.environment,
        production: (tierStates[alias] as InstanceTierState).production,
        identity: identityOf(instance),
        tierState: tierStates[alias] as InstanceTierState,
        client: () => (client ??= factory(alias, instance)),
        get roles() {
          return roleStates.get(alias) ?? notYet;
        },
      };
    });
  const byAlias = new Map(instances.map((i) => [i.alias, i]));

  return {
    config,
    configSource: loaded.source.kind,
    readOnly: loaded.readOnly,
    allowProductionElevated,
    profiles: options.profiles ?? config.profiles,
    defaultInstance: config.defaultInstance,
    instances,
    confirmations: options.confirmations ?? new ConfirmationService(),
    logger,
    instance(alias) {
      const found = byAlias.get(alias ?? config.defaultInstance);
      if (found === undefined) {
        throw new SnError(
          'INSTANCE_UNKNOWN',
          `Unknown instance ${JSON.stringify((alias ?? '').slice(0, 64))}.`,
          {
            hint: `Use one of: ${instances.map((i) => i.alias).join(', ')} (instance_list shows them).`,
          },
        );
      }
      return found;
    },
    setRoleStates(states) {
      roleStates = new Map(states);
    },
    get hiddenTools() {
      return hiddenTools;
    },
    setHiddenTools(hidden) {
      hiddenTools = [...hidden];
    },
  };
}
