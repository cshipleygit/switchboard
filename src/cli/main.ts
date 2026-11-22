/**
 * The `switchboard` command line (SPEC §13). `serve` (the default command; stdio or HTTP),
 * `login`, `logout` and `token` are wired; `setup`, `doctor`, `config` and `tools` arrive in later
 * milestones.
 */
import { Command, CommanderError } from 'commander';
import { LoginError } from '../auth/oauth-user-pkce.js';
import { ConfigError } from '../config/errors.js';
import { createLogger, type Logger } from '../logging/logger.js';
import { redactString } from '../logging/redact.js';
import { SnError } from '../sn/errors.js';
import { VERSION } from '../version.js';
import { openSystemBrowser } from './browser.js';
import type { CliEnvironment } from './instance.js';
import { processIo, type CliIo } from './io.js';
import { runLogin } from './login.js';
import { runLogout } from './logout.js';
import { runServe, type ServeFlags } from './serve.js';
import { runTokenCreate, runTokenList, runTokenRevoke } from './token.js';

export interface MainDeps extends CliEnvironment {
  /** Replaces `runServe` (tests). */
  readonly serve?: (flags: ServeFlags) => Promise<unknown>;
  readonly io?: CliIo;
  readonly logger?: Logger;
  readonly openBrowser?: (url: string) => Promise<void>;
  /** Cancels a running login. Defaults to Ctrl+C (SIGINT). */
  readonly signal?: AbortSignal;
  readonly loginTimeoutMs?: number;
  /** Fixed random bytes for `token create` (tests). */
  readonly random?: (size: number) => Buffer;
}

interface InstanceOptions {
  readonly config?: string;
  readonly envFile?: string;
}

function withInstanceOptions(cmd: Command): Command {
  return cmd
    .option('--config <path>', 'config file to use')
    .option('--env-file <path>', 'load environment variables from this file first');
}

/** Ctrl+C aborts the returned signal once; a second Ctrl+C gets Node's default (exit). */
function interruptSignal(): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onSigint = () => controller.abort();
  process.once('SIGINT', onSigint);
  return { signal: controller.signal, dispose: () => process.off('SIGINT', onSigint) };
}

function report(err: unknown, io: CliIo): void {
  if (err instanceof LoginError || err instanceof SnError) {
    io.err(`switchboard: ${err.code}: ${redactString(err.message)}\n`);
    if (err.hint !== undefined) io.err(`Hint: ${redactString(err.hint)}\n`);
  } else if (err instanceof ConfigError) {
    io.err(`switchboard: ${err.code}: ${err.message}\n`);
    for (const issue of err.issues) {
      const line = `${issue.path}: ${issue.message}`;
      // A single-issue error usually carries it in the message already.
      if (!err.message.includes(line)) io.err(`  ${line}\n`);
    }
  } else {
    const message = err instanceof Error ? err.message : 'unknown error';
    io.err(`switchboard: unexpected error: ${redactString(message)}\n`);
  }
}

/** Runs the CLI with `argv` (without the node and script paths) and returns the exit code. */
export async function main(argv: readonly string[], deps: MainDeps = {}): Promise<number> {
  const io = deps.io ?? processIo;
  const logger =
    deps.logger ?? createLogger({ level: 'warn', stream: { write: (line) => io.err(line) } });
  let exitCode = 0;

  const program = new Command('switchboard')
    .description('MCP server for ServiceNow')
    .version(VERSION, '-v, --version', 'print the version')
    .helpOption('-h, --help', 'show help')
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({ writeOut: (s) => io.out(s), writeErr: (s) => io.err(s) });

  withInstanceOptions(
    program
      .command('serve', { isDefault: true })
      .description('start the MCP server (stdio or Streamable HTTP; this is the default command)')
      .option('--transport <kind>', 'stdio (default) or http', 'stdio')
      .option('--host <address>', 'HTTP: address to bind (default 127.0.0.1)')
      .option('--port <port>', 'HTTP: port to listen on (default 8765)')
      .option('--path <path>', 'HTTP: endpoint path (default /mcp)')
      .option('--allow-remote', 'HTTP: allow binding a non-loopback address')
      .option('--tls-cert <file>', 'HTTP: TLS certificate (PEM), with --tls-key')
      .option('--tls-key <file>', 'HTTP: TLS private key (PEM), with --tls-cert')
      .option(
        '--behind-proxy',
        'HTTP: a TLS-terminating proxy is in front (non-loopback without TLS)',
      )
      .option('--profile <list>', 'comma list of tool profiles; overrides the config')
      .option('--read-only', 'force every instance to read-only (same as SWITCHBOARD_READ_ONLY)')
      .option(
        '--allow-production-elevated',
        'allow the elevated, ai and atf tiers on production instances that list them',
      )
      .option('--log-level <level>', 'error, warn, info or debug; overrides the config'),
  ).action(async (opts: ServeFlags) => {
    if (deps.serve !== undefined) {
      await deps.serve(opts);
    } else {
      await runServe(opts, {
        ...(deps.env === undefined ? {} : { env: deps.env }),
        ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
        ...(deps.loadKeyring === undefined ? {} : { loadKeyring: deps.loadKeyring }),
      });
    }
    exitCode = 0;
  });

  withInstanceOptions(
    program
      .command('login')
      .description('sign in to an oauth_user instance in your browser (per-user OAuth with PKCE)')
      .argument('<alias>', 'instance alias from the config')
      .option('--no-browser', 'print the sign-in URL instead of opening a browser'),
  ).action(async (alias: string, opts: InstanceOptions & { browser: boolean }) => {
    const interrupt = deps.signal === undefined ? interruptSignal() : undefined;
    try {
      exitCode = await runLogin(
        alias,
        { ...opts, browser: opts.browser },
        {
          ...deps,
          io,
          logger,
          openBrowser: deps.openBrowser ?? openSystemBrowser,
          ...((deps.signal ?? interrupt?.signal) === undefined
            ? {}
            : { signal: (deps.signal ?? interrupt?.signal) as AbortSignal }),
          ...(deps.loginTimeoutMs === undefined ? {} : { timeoutMs: deps.loginTimeoutMs }),
        },
      );
    } finally {
      interrupt?.dispose();
    }
  });

  withInstanceOptions(
    program
      .command('logout')
      .description('delete the stored sign-in for an instance and revoke it on the instance')
      .argument('<alias>', 'instance alias from the config')
      .option('--no-revoke', 'only delete the local copy; do not contact the instance'),
  ).action(async (alias: string, opts: InstanceOptions & { revoke: boolean }) => {
    exitCode = await runLogout(alias, { ...opts, revoke: opts.revoke }, { ...deps, io, logger });
  });

  const token = program
    .command('token')
    .description('manage bearer tokens for the HTTP transport (only hashes are stored)');
  const tokenDeps = () => ({
    io,
    ...(deps.env === undefined ? {} : { env: deps.env }),
    ...(deps.pathContext === undefined ? {} : { pathContext: deps.pathContext }),
    ...(deps.random === undefined ? {} : { random: deps.random }),
  });
  withInstanceOptions(
    token.command('create').description('create a token, print it once, store its hash'),
  ).action(async (opts: InstanceOptions) => {
    exitCode = await runTokenCreate(opts, tokenDeps());
  });
  withInstanceOptions(token.command('list').description('list token ids')).action(
    async (opts: InstanceOptions) => {
      exitCode = await runTokenList(opts, tokenDeps());
    },
  );
  withInstanceOptions(
    token
      .command('revoke')
      .description('remove a token by id (from `token list`)')
      .argument('<id>', 'token id or a unique prefix of at least 8 characters'),
  ).action(async (id: string, opts: InstanceOptions) => {
    exitCode = await runTokenRevoke(id, opts, tokenDeps());
  });

  try {
    await program.parseAsync([...argv], { from: 'user' });
    return exitCode;
  } catch (err) {
    if (err instanceof CommanderError) return err.exitCode;
    report(err, io);
    return 1;
  }
}
