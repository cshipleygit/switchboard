/**
 * `switchboard token create|list|revoke` (SPEC §13, §2.4): bearer tokens for the HTTP transport.
 *
 * `create` prints the token once on stdout and stores only its `sha256:` hash in the config file's
 * `http.tokenHashes`. `list` shows the short ids (first 12 hex characters of each hash);
 * `revoke <id>` removes the hash whose id starts with the given prefix (at least 8 characters,
 * and it must match exactly one). A running server reads the hashes at startup, so changes take
 * effect when it restarts.
 */
import { ConfigError } from '../config/errors.js';
import { loadConfig } from '../config/load.js';
import { updateConfigFile, type JsonObject } from '../config/write.js';
import { createToken, tokenId } from '../server/http-guards.js';
import type { CliEnvironment, ConfigFlags } from './instance.js';
import type { CliIo } from './io.js';

export interface TokenDeps extends CliEnvironment {
  readonly io: CliIo;
  /** Tests inject fixed bytes. */
  readonly random?: (size: number) => Buffer;
}

const RESTART_NOTE = 'A running HTTP server picks this up when it restarts.\n';

async function configFile(
  flags: ConfigFlags,
  deps: TokenDeps,
): Promise<{ path: string; hashes: readonly string[] }> {
  const loaded = await loadConfig({
    ...(flags.config === undefined ? {} : { configPath: flags.config }),
    ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
    env: deps.env ?? process.env,
    ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
  });
  if (loaded.source.kind !== 'file') {
    throw new ConfigError(
      'CONFIG_NOT_FOUND',
      'Tokens are stored in a config file, but none is in use (env mode). Create one or pass --config <path>.',
    );
  }
  return { path: loaded.source.path, hashes: loaded.config.http.tokenHashes };
}

function withHashes(raw: JsonObject, hashes: readonly string[]): JsonObject {
  const http =
    typeof raw['http'] === 'object' && raw['http'] !== null ? (raw['http'] as JsonObject) : {};
  return { ...raw, http: { ...http, tokenHashes: [...hashes] } };
}

export async function runTokenCreate(flags: ConfigFlags, deps: TokenDeps): Promise<number> {
  const file = await configFile(flags, deps);
  const created = createToken(deps.random);
  await updateConfigFile(file.path, (raw) => withHashes(raw, [...file.hashes, created.hash]));
  deps.io.err(
    `Stored the hash of token ${tokenId(created.hash)} in ${file.path}. The token is shown once; ` +
      'copy it now. Clients send it as "Authorization: Bearer <token>".\n',
  );
  deps.io.err(RESTART_NOTE);
  deps.io.out(`${created.token}\n`);
  return 0;
}

export async function runTokenList(flags: ConfigFlags, deps: TokenDeps): Promise<number> {
  const file = await configFile(flags, deps);
  if (file.hashes.length === 0) {
    deps.io.out(`No HTTP tokens in ${file.path}.\n`);
    return 0;
  }
  for (const h of file.hashes) deps.io.out(`${tokenId(h)}\n`);
  return 0;
}

export async function runTokenRevoke(
  id: string,
  flags: ConfigFlags,
  deps: TokenDeps,
): Promise<number> {
  const prefix = id.trim().toLowerCase();
  if (!/^[0-9a-f]{8,64}$/.test(prefix)) {
    throw new ConfigError(
      'CONFIG_INVALID',
      'the token id must be 8 or more hex characters (see `switchboard token list`)',
    );
  }
  const file = await configFile(flags, deps);
  const matches = file.hashes.filter((h) => h.slice('sha256:'.length).startsWith(prefix));
  if (matches.length === 0) {
    deps.io.err(`No token with id ${prefix} in ${file.path}.\n`);
    return 1;
  }
  if (matches.length > 1) {
    deps.io.err(`Id ${prefix} matches ${String(matches.length)} tokens; give more characters.\n`);
    return 1;
  }
  await updateConfigFile(file.path, (raw) =>
    withHashes(
      raw,
      file.hashes.filter((h) => h !== matches[0]),
    ),
  );
  deps.io.out(`Revoked token ${tokenId(matches[0] as string)}.\n`);
  deps.io.err(RESTART_NOTE);
  return 0;
}
