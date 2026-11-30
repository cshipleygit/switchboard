/**
 * `npm run eval`: the scripted suite (SPEC §15.4). No model and no network: each task's reference
 * tool calls are replayed against the fake instance, each call's outcome is checked, and the
 * task's grader runs on the result. CI runs it on every pull request; it must pass 100%.
 *
 * Besides the grader, a scripted run fails when a reference call isn't in the task's tool list,
 * returns another outcome than expected, or when the fake instance met a request it couldn't
 * answer faithfully.
 */
import { pathToFileURL } from 'node:url';
import { startTask } from './harness.js';
import { buildReport, emptyUsage, writeReport, type RunResult } from './report.js';
import { check } from './tasks/checks.js';
import { TASKS } from './tasks/index.js';
import type { Check, EvalTask, Expect, ToolCall } from './tasks/types.js';

function describe(call: ToolCall): string {
  if (call.errorCode !== undefined) return `error ${call.errorCode}`;
  if (call.isError) return 'an error';
  return call.status ?? 'ok';
}

function meets(call: ToolCall, expect: Expect): boolean {
  if (expect === 'ok') return !call.isError && call.status === undefined;
  if (expect === 'confirmation_required') return !call.isError && call.status === expect;
  return call.isError && call.errorCode === expect.error;
}

export async function runScripted(task: EvalTask): Promise<RunResult> {
  const started = performance.now();
  const harness = await startTask(task);
  const steps: Check[] = [];
  const visible = new Set(harness.tools.map((t) => t.name));
  let answer = '';
  let error: string | undefined;
  try {
    answer = await task.reference({
      call: async (name, args, expect = 'ok') => {
        if (!visible.has(name)) {
          steps.push(check(`reference tool ${name} is in the task's tool list`, false));
        }
        const result = await harness.call(name, args);
        const expected = typeof expect === 'string' ? expect : `error ${expect.error}`;
        steps.push(
          check(
            `${name} returns ${expected}`,
            meets(result, expect),
            meets(result, expect)
              ? undefined
              : `got ${describe(result)}: ${result.text.slice(0, 300)}`,
          ),
        );
        return result;
      },
    });
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
  }
  const problems = Object.values(harness.fakes).flatMap((f) => f.problems);
  const checks = [
    ...steps,
    ...task.grade({ fakes: harness.fakes, trace: harness.trace, answer }),
    check(
      'the fake instance answered every request',
      problems.length === 0,
      problems.join('; ') || undefined,
    ),
  ];
  await harness.close();
  return {
    id: task.id,
    kind: task.kind,
    run: 1,
    pass: error === undefined && checks.every((c) => c.pass),
    checks,
    turns: 0,
    toolCalls: harness.trace.map((c) => c.name),
    usage: emptyUsage(),
    costUsd: 0,
    ms: Math.round(performance.now() - started),
    ...(error === undefined ? {} : { error }),
  };
}

async function main(): Promise<void> {
  const startedAt = new Date().toISOString();
  const only = process.argv.slice(2).filter((a) => !a.startsWith('--'));
  const tasks = only.length === 0 ? TASKS : TASKS.filter((t) => only.includes(t.id));
  if (tasks.length === 0) throw new Error(`no task matches ${only.join(', ')}`);

  const results: RunResult[] = [];
  for (const task of tasks) results.push(await runScripted(task));
  const failures = results.filter((r) => !r.pass).map((r) => `${r.id} failed`);
  const report = buildReport('scripted', results, startedAt, failures);
  process.stdout.write(writeReport(report));
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
