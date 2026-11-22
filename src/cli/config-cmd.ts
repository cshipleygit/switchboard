/** `switchboard config validate|path` (SPEC §13). Neither contacts an instance. */
import { loadConfig } from '../config/load.js';
import { defaultConfigPath } from '../config/paths.js';
import type { CliEnvironment, ConfigFlags } from './instance.js';
import type { CliIo } from './io.js';

export interface ConfigCmdDeps extends CliEnvironment {
  readonly io: CliIo;
}

/** Prints the config file in use, or where the default one would be. */
export async function runConfigPath(flags: ConfigFlags, deps: ConfigCmdDeps): Promise<number> {
  const env = deps.env ?? process.env;
  try {
    const loaded = await loadConfig({
      ...(flags.config === undefined ? {} : { configPath: flags.config }),
      ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
      env,
      ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
    });
    deps.io.out(
      loaded.source.kind === 'file'
        ? `${loaded.source.path}\n`
        : 'No config file in use: configuration comes from SN_* environment variables.\n',
    );
  } catch {
    // A missing or broken file still has a location worth printing.
    const explicit = flags.config ?? env['SWITCHBOARD_CONFIG'];
    deps.io.out(`${explicit ?? defaultConfigPath(deps.pathContext)}\n`);
  }
  return 0;
}

/** Validates the config (schema only; secrets and instances are not touched). */
export async function runConfigValidate(flags: ConfigFlags, deps: ConfigCmdDeps): Promise<number> {
  const loaded = await loadConfig({
    ...(flags.config === undefined ? {} : { configPath: flags.config }),
    ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
    env: deps.env ?? process.env,
    ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
  });
  const aliases = Object.keys(loaded.config.instances).sort();
  deps.io.out(
    `Config is valid (${loaded.source.kind === 'file' ? loaded.source.path : 'environment variables'}): ` +
      `${String(aliases.length)} instance(s): ${aliases.join(', ')}.\n`,
  );
  for (const w of loaded.warnings) deps.io.err(`warning: ${w}\n`);
  return 0;
}
