/**
 * `switchboard tools [--profile ...]` (SPEC §13): the tools the server would register, with tiers.
 *
 * It applies the same filter as the server (profiles, then tiers) against the configured
 * instances, but never contacts an instance, so the role filter (which needs a live role lookup)
 * is not applied; tools hidden only by roles at runtime still show here. With no config at all it
 * lists the tools for the chosen profiles with every opt-in tier off.
 */
import { ConfigError } from '../config/errors.js';
import { loadConfig } from '../config/load.js';
import { PROFILES, type Profile } from '../config/schema.js';
import { filterTools } from '../permissions/profiles.js';
import { resolveTierState, type InstanceTierState } from '../permissions/tiers.js';
import type { ToolDefinition } from '../server/define-tool.js';
import { ALL_TOOLS } from '../tools/index.js';
import type { CliEnvironment, ConfigFlags } from './instance.js';
import type { CliIo } from './io.js';

export interface ToolsFlags extends ConfigFlags {
  readonly profile?: string;
  readonly all?: boolean;
  readonly json?: boolean;
}

export interface ToolsDeps extends CliEnvironment {
  readonly io: CliIo;
  readonly tools?: readonly ToolDefinition[];
}

export function parseProfileList(value: string): Profile[] {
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

export async function runTools(flags: ToolsFlags, deps: ToolsDeps): Promise<number> {
  let profiles: Profile[] | undefined =
    flags.profile === undefined ? undefined : parseProfileList(flags.profile);
  let tierStates: InstanceTierState[] = [];
  let note: string | undefined;
  try {
    const loaded = await loadConfig({
      ...(flags.config === undefined ? {} : { configPath: flags.config }),
      ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
      env: deps.env ?? process.env,
      ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
    });
    profiles ??= loaded.config.profiles;
    tierStates = Object.keys(loaded.config.instances)
      .sort()
      .map((alias) =>
        resolveTierState(alias, loaded.config.instances[alias] as never, {
          allowProductionElevated: false,
          readOnly: loaded.readOnly,
          configSource: loaded.source.kind,
        }),
      );
  } catch (err) {
    if (!(err instanceof ConfigError) || err.code !== 'CONFIG_NOT_FOUND') throw err;
    profiles ??= ['standard'];
    note = 'No configuration found: showing tools with every opt-in tier off.';
  }

  const { visible, hidden } = filterTools(deps.tools ?? ALL_TOOLS, {
    profiles,
    tierStates,
  });

  if (flags.json === true) {
    deps.io.out(
      `${JSON.stringify(
        {
          profiles,
          tools: visible.map((t) => ({
            name: t.name,
            group: t.group,
            tier: t.tier,
            ...(t.requiredRoles === undefined ? {} : { requiredRoles: t.requiredRoles }),
          })),
          ...(flags.all === true ? { hidden } : {}),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (note !== undefined) deps.io.err(`${note}\n`);
  const width = Math.max(4, ...visible.map((t) => t.name.length));
  deps.io.out(`${'TOOL'.padEnd(width)}  ${'TIER'.padEnd(9)}  GROUP\n`);
  for (const t of visible) {
    deps.io.out(`${t.name.padEnd(width)}  ${t.tier.padEnd(9)}  ${t.group}\n`);
  }
  deps.io.out(
    `\n${String(visible.length)} tools registered for profiles: ${profiles.join(', ')} ` +
      `(${String(hidden.length)} left out by profile or tier).\n`,
  );
  if (flags.all === true) {
    deps.io.out('\nLeft out:\n');
    for (const h of hidden) deps.io.out(`  ${h.name}: ${h.detail}\n`);
  }
  return 0;
}
