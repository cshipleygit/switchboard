/**
 * `switchboard runner [alias]` (SPEC §13): opens the instance's **scheduled** ATF client test
 * runner in the browser, once. Suites started through the CI/CD API (`atf_suite_run`) are only
 * picked up by a scheduled runner (or a cloud runner); a manual runner is not used, and a runner
 * in a background tab picks runs up late (PDI, 2026-11-23). The command sends no ServiceNow
 * request and handles no credentials: the person signs in in the browser.
 */
import { loadConfig } from '../config/load.js';
import { ConfigError } from '../config/errors.js';
import { scheduledRunnerUrl } from '../tools/atf/common.js';
import type { ConfigFlags, CliEnvironment } from './instance.js';
import type { CliIo } from './io.js';
import type { Prompter } from './setup/prompter.js';

export const RUNNER_BROWSERS = ['chrome', 'edge', 'firefox'] as const;
export type RunnerBrowser = (typeof RUNNER_BROWSERS)[number];

export interface RunnerFlags extends ConfigFlags {
  /** False with `--no-browser`: only print the URL. */
  readonly browser: boolean | string;
}

export interface RunnerDeps extends CliEnvironment {
  readonly io: CliIo;
  /** Opens `url`; with `browser`, a new window of that browser. */
  readonly openBrowser: (url: string, browser?: RunnerBrowser) => Promise<void>;
  /** Asked before opening a production instance's runner. */
  readonly prompter: () => Prompter;
}

const GUIDANCE = [
  'Sign in there as the user the UI test steps should run as.',
  'Keep that tab or window visible while tests run: a background tab picks runs up late.',
  'One runner serves every run. For regular runs, keep it on a spare machine or VM.',
  'Close it when you are done: an open runner runs scheduled tests in that session.',
];

/** `--browser` takes a value; commander gives `true` for a bare `--browser` and `false` for `--no-browser`. */
function browserChoice(value: boolean | string): RunnerBrowser | undefined | 'none' {
  if (value === false) return 'none';
  if (value === true) return undefined;
  const v = value.trim().toLowerCase();
  if ((RUNNER_BROWSERS as readonly string[]).includes(v)) return v as RunnerBrowser;
  throw new ConfigError(
    'CONFIG_INVALID',
    `--browser must be one of ${RUNNER_BROWSERS.join(', ')} (got "${value}")`,
  );
}

export async function runRunner(
  alias: string | undefined,
  flags: RunnerFlags,
  deps: RunnerDeps,
): Promise<number> {
  const choice = browserChoice(flags.browser);
  const loaded = await loadConfig({
    ...(flags.config === undefined ? {} : { configPath: flags.config }),
    ...(flags.envFile === undefined ? {} : { envFile: flags.envFile }),
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
  });
  const aliases = Object.keys(loaded.config.instances).sort();
  const name =
    alias ?? loaded.config.defaultInstance ?? (aliases.length === 1 ? aliases[0] : undefined);
  if (name === undefined) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `Several instances are configured (${aliases.join(', ')}); name one: switchboard runner <alias>`,
    );
  }
  const instance = loaded.config.instances[name];
  if (instance === undefined) {
    throw new ConfigError(
      'CONFIG_INVALID',
      `Unknown instance "${name}". Configured: ${aliases.join(', ')}`,
    );
  }
  // The configured origin and a fixed path (shared with atf_suite_run's hint).
  const url = scheduledRunnerUrl(instance.url);

  if (instance.environment === 'production' && choice !== 'none') {
    deps.io.err(
      `Instance "${name}" is production. UI test steps run in the runner's browser session, as the signed-in user.\n`,
    );
    const ok = await deps.prompter().confirm('Open the ATF test runner for it?', false);
    if (!ok) {
      deps.io.err('Not opened.\n');
      return 1;
    }
  }

  if (choice === 'none') {
    deps.io.out(`Scheduled ATF test runner for ${name}:\n  ${url}\n`);
  } else {
    await deps.openBrowser(url, choice);
    deps.io.out(
      `Opened the scheduled ATF test runner for ${name}${choice === undefined ? '' : ` in a new ${choice} window`}. If it did not open, visit:\n  ${url}\n`,
    );
  }
  deps.io.out(`${GUIDANCE.map((g) => `- ${g}`).join('\n')}\n`);
  return 0;
}
