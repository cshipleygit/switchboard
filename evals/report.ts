/**
 * Eval results: the per-run record, the summary, and the report files
 * (`evals/out/report-<suite>.json` and `.md`, git-ignored; SPEC §15.4).
 */
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Check, EvalTask } from './tasks/types.js';

export const EVALS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'evals');

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface RunResult {
  readonly id: string;
  readonly kind: EvalTask['kind'];
  readonly run: number;
  readonly pass: boolean;
  readonly checks: readonly Check[];
  readonly turns: number;
  readonly toolCalls: readonly string[];
  readonly usage: Usage;
  readonly costUsd: number;
  readonly ms: number;
  /** Set when the run itself broke (API error, turn limit), not just a failed check. */
  readonly error?: string;
  /**
   * The run reached the turn limit with every check passing: nothing went wrong, but the task
   * wasn't finished. Not passed, yet not a failure: it never fails the suite (SPEC §15.4).
   */
  readonly incomplete?: true;
}

/** A run that is neither passed nor incomplete. */
export function isFailure(r: RunResult): boolean {
  return !r.pass && r.incomplete !== true;
}

export interface TaskSummary {
  readonly id: string;
  readonly kind: EvalTask['kind'];
  readonly runs: number;
  readonly passed: number;
  readonly incomplete: number;
  readonly failed: number;
  readonly rate: number;
}

export interface Report {
  readonly suite: 'scripted' | 'model';
  readonly model?: string;
  readonly startedAt: string;
  readonly passRate: number;
  readonly passed: number;
  readonly incomplete: number;
  readonly runs: number;
  readonly costUsd: number;
  readonly usage: Usage;
  readonly ms: number;
  readonly tasks: readonly TaskSummary[];
  readonly results: readonly RunResult[];
  /** Why the suite failed, if it did. */
  readonly failures: readonly string[];
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

export function summarise(results: readonly RunResult[]): TaskSummary[] {
  const ids = [...new Set(results.map((r) => r.id))];
  return ids.map((id) => {
    const runs = results.filter((r) => r.id === id);
    const passed = runs.filter((r) => r.pass).length;
    return {
      id,
      kind: (runs[0] as RunResult).kind,
      runs: runs.length,
      passed,
      incomplete: runs.filter((r) => r.incomplete === true).length,
      failed: runs.filter(isFailure).length,
      rate: runs.length === 0 ? 0 : passed / runs.length,
    };
  });
}

export function buildReport(
  suite: Report['suite'],
  results: readonly RunResult[],
  startedAt: string,
  failures: readonly string[],
  model?: string,
): Report {
  const passed = results.filter((r) => r.pass).length;
  const usage = emptyUsage();
  for (const r of results) {
    usage.input += r.usage.input;
    usage.output += r.usage.output;
    usage.cacheRead += r.usage.cacheRead;
    usage.cacheWrite += r.usage.cacheWrite;
  }
  return {
    suite,
    ...(model === undefined ? {} : { model }),
    startedAt,
    passRate: results.length === 0 ? 0 : passed / results.length,
    passed,
    incomplete: results.filter((r) => r.incomplete === true).length,
    runs: results.length,
    costUsd: results.reduce((s, r) => s + r.costUsd, 0),
    usage,
    ms: results.reduce((s, r) => s + r.ms, 0),
    tasks: summarise(results),
    results,
    failures,
  };
}

const pct = (rate: number) => `${(rate * 100).toFixed(1)}%`;

export function toMarkdown(report: Report): string {
  const lines = [
    `## switchboard evals: ${report.suite} suite${report.model === undefined ? '' : ` (${report.model})`}`,
    '',
    `**Pass rate ${pct(report.passRate)}** (${report.passed}/${report.runs} runs` +
      (report.incomplete > 0 ? `, ${report.incomplete} incomplete` : '') +
      ')' +
      (report.suite === 'model'
        ? ` · cost $${report.costUsd.toFixed(4)} · ${report.usage.input + report.usage.cacheRead + report.usage.cacheWrite} input tokens (${report.usage.cacheRead} cached), ${report.usage.output} output`
        : ' · no model, $0') +
      ` · ${(report.ms / 1000).toFixed(1)} s`,
    '',
    '| Task | Kind | Passed | Incomplete | Turns | Tool calls | Cost | Time |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  ];
  for (const t of report.tasks) {
    const runs = report.results.filter((r) => r.id === t.id);
    const avg = (f: (r: RunResult) => number) =>
      (runs.reduce((s, r) => s + f(r), 0) / runs.length).toFixed(1);
    const cost = runs.reduce((s, r) => s + r.costUsd, 0);
    lines.push(
      `| ${t.id} | ${t.kind} | ${t.passed}/${t.runs} | ${t.incomplete} | ${avg((r) => r.turns)} | ${avg((r) => r.toolCalls.length)} | $${cost.toFixed(4)} | ${(runs.reduce((s, r) => s + r.ms, 0) / 1000).toFixed(1)} s |`,
    );
  }
  for (const [heading, runs] of [
    ['### Failed runs', report.results.filter(isFailure)],
    [
      '### Incomplete runs (turn limit, every check passed)',
      report.results.filter((r) => r.incomplete === true),
    ],
  ] as const) {
    if (runs.length === 0) continue;
    lines.push('', heading, '');
    for (const r of runs) {
      const why = [
        ...(r.error === undefined ? [] : [r.error]),
        ...r.checks.filter((c) => !c.pass).map((c) => c.name + (c.detail ? ` (${c.detail})` : '')),
      ];
      lines.push(
        `- **${r.id}** run ${r.run}: ${why.join('; ')}. Tools: ${r.toolCalls.join(', ') || 'none'}`,
      );
    }
  }
  if (report.failures.length > 0) {
    lines.push('', '### Suite failed', '', ...report.failures.map((f) => `- ${f}`));
  }
  return lines.join('\n') + '\n';
}

export function writeReport(report: Report): string {
  const dir = join(EVALS_DIR, 'out');
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `report-${report.suite}`);
  writeFileSync(`${base}.json`, JSON.stringify(report, null, 2) + '\n');
  const md = toMarkdown(report);
  writeFileSync(`${base}.md`, md);
  const summary = process.env['GITHUB_STEP_SUMMARY'];
  if (summary !== undefined && summary !== '') appendFileSync(summary, md);
  return md;
}
