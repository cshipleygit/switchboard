export { ConfigError, formatIssues, formatPath } from './errors.js';
export type { ConfigErrorCode, ConfigIssue } from './errors.js';
export { loadConfig, validateConfig, ENV_MODE_ALIAS } from './load.js';
export type { ConfigSource, LoadedConfig, LoadOptions } from './load.js';
export { configDir, credentialsPath, defaultConfigPath } from './paths.js';
export {
  AUTH_MODES,
  CREDENTIAL_STORES,
  ENVIRONMENTS,
  PROFILES,
  TIERS,
  configSchema,
} from './schema.js';
export type {
  AuthConfig,
  AuthMode,
  Environment,
  InstanceConfig,
  OptInTier,
  Profile,
  SwitchboardConfig,
  Tier,
} from './schema.js';
export { SecretResolver, parseSecretRef, resolveAuth } from './secrets.js';
export type { KeychainReader, ResolvedAuth, SecretRef } from './secrets.js';
