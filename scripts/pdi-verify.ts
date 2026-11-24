/**
 * The PDI verification run (SPEC §15.3): runs the per-area PDI checks one after another.
 *
 *   npm run build && npm run pdi:verify              # read only
 *   npm run build && npm run pdi:verify -- --writes  # plus the write checks (test records only)
 *
 * Host-locked: exits before starting anything unless SN_INSTANCE_URL is the owner PDI
 * (https://dev437542.service-now.com). Each area script checks the host again on its own.
 * Credentials come from the environment (`node --env-file=.env`), are passed to the area
 * scripts through their environment only, and are never printed.
 *
 * Read-only mode runs every area script without `--writes`. `--writes` passes `--writes` to the
 * scripts that take it and adds the two that always write (`pdi-generic-write`, `pdi-atf-run`).
 * Write checks use the `[switchboard-verify]` prefix and clean up after themselves; each script
 * reports anything it could not delete.
 *
 * The run stops at the first failing script, so a login failure (401) is never repeated
 * (account lockout). Probe scripts (`*-probe`, `pdi-atf-glidevar`, `pdi-atf-acl`) are
 * investigation tools, not checks, and are not run.
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALLOWED_ORIGIN = 'https://dev437542.service-now.com';
const WRITES = process.argv.includes('--writes');

interface Step {
  /** Script name under build/scripts, without `.js`. */
  readonly script: string;
  /** What it covers, for the summary. */
  readonly covers: string;
  /** `reads`: never writes. `flag`: writes only with `--writes`. `always`: always writes. */
  readonly writes: 'reads' | 'flag' | 'always';
}

/** In order: the login check first, so a credential problem stops everything at once. */
export const STEPS: readonly Step[] = [
  { script: 'pdi-smoke', covers: 'login, client, URL builder', writes: 'reads' },
  { script: 'pdi-serve', covers: 'meta tools, role discovery', writes: 'reads' },
  { script: 'pdi-classify', covers: 'table classifier', writes: 'reads' },
  { script: 'pdi-generic', covers: 'generic read tools', writes: 'reads' },
  { script: 'pdi-generic-write', covers: 'generic write tools', writes: 'always' },
  { script: 'pdi-itsm', covers: 'incident, problem', writes: 'flag' },
  { script: 'pdi-change', covers: 'change', writes: 'flag' },
  { script: 'pdi-catalog', covers: 'catalog, requests, approvals, knowledge', writes: 'flag' },
  { script: 'pdi-identity', covers: 'users, groups, roles', writes: 'flag' },
  { script: 'pdi-cmdb', covers: 'CMDB', writes: 'flag' },
  { script: 'pdi-updateset', covers: 'update sets, CI/CD', writes: 'flag' },
  { script: 'pdi-dev', covers: 'developer artifacts, properties', writes: 'flag' },
  { script: 'pdi-flow', covers: 'Flow Designer, reporting', writes: 'reads' },
  { script: 'pdi-catalogadmin', covers: 'catalog authoring', writes: 'flag' },
  { script: 'pdi-atf', covers: 'ATF authoring', writes: 'flag' },
  { script: 'pdi-atf-run', covers: 'ATF runs', writes: 'always' },
];

/** The steps for a mode, with the arguments each one gets. */
export function plan(writes: boolean): { step: Step; args: string[] }[] {
  return STEPS.filter((s) => writes || s.writes !== 'always').map((step) => ({
    step,
    args: writes && step.writes === 'flag' ? ['--writes'] : [],
  }));
}

/** Exact match with the owner PDI (a single trailing slash is tolerated). */
export function hostAllowed(url: string | undefined): boolean {
  return url !== undefined && url.replace(/\/$/, '') === ALLOWED_ORIGIN;
}

function main(): number {
  if (!hostAllowed(process.env['SN_INSTANCE_URL'])) {
    process.stderr.write(
      'host check failed: SN_INSTANCE_URL is not the owner PDI; nothing was started\n',
    );
    return 2;
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const steps = plan(WRITES);
  const missing = steps.filter(({ step }) => !existsSync(join(here, `${step.script}.js`)));
  if (missing.length > 0) {
    process.stderr.write(
      `missing compiled scripts: ${missing.map(({ step }) => step.script).join(', ')} (run tsc -p tsconfig.scripts.json)\n`,
    );
    return 2;
  }

  process.stderr.write(
    `pdi-verify: ${WRITES ? 'reads and writes' : 'read only'}, ${steps.length} checks\n`,
  );
  const results: { script: string; covers: string; status: string }[] = [];
  let failed = false;
  for (const { step, args } of steps) {
    if (failed) {
      results.push({ script: step.script, covers: step.covers, status: 'not run' });
      continue;
    }
    process.stderr.write(`\n=== ${step.script} ${args.join(' ')} (${step.covers})\n`);
    // No shell: node itself, with a fixed script path and fixed arguments.
    const res = spawnSync(process.execPath, [join(here, `${step.script}.js`), ...args], {
      stdio: 'inherit',
      env: process.env,
    });
    const ok = res.status === 0 && res.error === undefined;
    results.push({
      script: step.script,
      covers: step.covers,
      status: ok ? 'pass' : `FAIL (exit ${String(res.status ?? res.signal ?? 'error')})`,
    });
    if (!ok) failed = true;
  }

  process.stderr.write('\n=== summary\n');
  for (const r of results) {
    process.stderr.write(`${r.status.padEnd(14)} ${r.script.padEnd(20)} ${r.covers}\n`);
  }
  if (failed) {
    process.stderr.write(
      '\nStopped at the first failure. If it was a login failure, fix the credentials before running again.\n',
    );
  }
  return failed ? 1 : 0;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
