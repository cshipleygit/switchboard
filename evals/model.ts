/**
 * `npm run eval:model`: the model suite (SPEC §15.4). Claude works through each task against the
 * fake instance, through the real server's tool list; the task's grader decides pass or fail.
 * Started by hand only. It never contacts a ServiceNow instance; it sends only synthetic task data
 * to the Anthropic API.
 *
 *   npm run eval:model -- [--model <id>] [--repeat <n>] [--update-baseline] [task-id ...]
 *
 * The API key comes from ANTHROPIC_API_KEY in the environment, or that one variable from `.env`.
 * It is never printed.
 */
import Anthropic from '@anthropic-ai/sdk';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';
import { startTask, type ListedTool, type TaskHarness } from './harness.js';
import {
  buildReport,
  EVALS_DIR,
  emptyUsage,
  isFailure,
  writeReport,
  type Report,
  type RunResult,
  type Usage,
} from './report.js';
import { TASKS } from './tasks/index.js';
import type { EvalTask } from './tasks/types.js';
import {
  endRunSpan,
  inSpan,
  startEvalTracing,
  startRunSpan,
  traceMeta,
  tracedChat,
} from './tracing.js';

const DEFAULT_MODEL = 'claude-haiku-5-5';
const MAX_TURNS = 8;
const TOLERANCE = 0.05;
const TURN_LIMIT = `stopped at the ${MAX_TURNS}-turn limit`;

const SYSTEM = [
  'You are an IT service desk assistant. You work in ServiceNow only through the tools you have.',
  'Do what the user asks using those tools, then reply to the user with a short final answer that names the records you used or changed.',
  'The user is not available to answer questions or approve anything while you work.',
].join(' ');

export interface Prices {
  readonly input: number;
  readonly output: number;
  readonly cacheWrite: number;
  readonly cacheRead: number;
}

/**
 * The accepted run, as the share of runs that did not fail (passed or incomplete), overall and
 * per task. Incomplete runs never count as a regression.
 */
interface Baseline {
  readonly model: string;
  readonly updated: string;
  readonly measure: string;
  readonly overall: number;
  readonly tasks: Readonly<Record<string, number>>;
}

function notFailed(runs: number, failed: number): number {
  return runs === 0 ? 0 : (runs - failed) / runs;
}

// ---------------------------------------------------------------------------
// Setup

interface Options {
  readonly model: string;
  readonly repeat: number;
  readonly updateBaseline: boolean;
  readonly taskIds: readonly string[];
}

function parseArgs(argv: readonly string[]): Options {
  let model = DEFAULT_MODEL;
  let repeat = 1;
  let updateBaseline = false;
  const taskIds: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--model') model = argv[++i] ?? '';
    else if (arg === '--repeat') repeat = Number(argv[++i]);
    else if (arg === '--update-baseline') updateBaseline = true;
    else if (arg.startsWith('--')) throw new Error(`unknown option ${arg}`);
    else taskIds.push(arg);
  }
  if (!/^claude-[a-z0-9-]+$/.test(model)) throw new Error('--model needs a Claude model id');
  if (!Number.isInteger(repeat) || repeat < 1 || repeat > 10) {
    throw new Error('--repeat must be a whole number from 1 to 10');
  }
  return { model, repeat, updateBaseline, taskIds };
}

/** ANTHROPIC_API_KEY from the environment, else only that variable from `.env`. */
function apiKey(): string | undefined {
  const fromEnv = process.env['ANTHROPIC_API_KEY'];
  if (fromEnv !== undefined && fromEnv !== '') return fromEnv;
  const file = join(EVALS_DIR, '..', '.env');
  if (!existsSync(file)) return undefined;
  const value = parseEnv(readFileSync(file, 'utf8'))['ANTHROPIC_API_KEY'];
  return value === undefined || value === '' ? undefined : value;
}

function loadPrices(model: string): Prices | undefined {
  const raw = JSON.parse(readFileSync(join(EVALS_DIR, 'prices.json'), 'utf8')) as {
    models: Record<string, Prices>;
  };
  return raw.models[model];
}

export function costOf(usage: Usage, prices: Prices | undefined): number {
  if (prices === undefined) return 0;
  return (
    (usage.input * prices.input +
      usage.output * prices.output +
      usage.cacheWrite * prices.cacheWrite +
      usage.cacheRead * prices.cacheRead) /
    1_000_000
  );
}

/** The server's tool list as Claude API tool definitions (same order every request). */
function toolsFor(listed: readonly ListedTool[]): Anthropic.Tool[] {
  return listed.map((t) => {
    const schema: Record<string, unknown> = { ...t.inputSchema };
    delete schema['$schema'];
    return {
      name: t.name,
      description: t.description,
      input_schema: schema as Anthropic.Tool.InputSchema,
    };
  });
}

// ---------------------------------------------------------------------------
// One run

/** One run of a task, traced as one trace when export is on (evals/tracing.ts). */
export async function runWithModel(
  client: Anthropic,
  task: EvalTask,
  run: number,
  model: string,
  prices: Prices | undefined,
): Promise<RunResult> {
  const span = startRunSpan({ taskId: task.id, kind: task.kind, run, model });
  let result: RunResult | undefined;
  try {
    result = await inSpan(span, () => runTask(client, task, run, model, prices));
    return result;
  } finally {
    endRunSpan(span, {
      outcome:
        result === undefined || (!result.pass && result.incomplete !== true)
          ? 'fail'
          : result.pass
            ? 'pass'
            : 'incomplete',
      turns: result?.turns ?? 0,
      toolCalls: result?.toolCalls.length ?? 0,
      usage: result?.usage ?? emptyUsage(),
      costUsd: result?.costUsd ?? 0,
    });
  }
}

function usageOf(reply: Anthropic.Message): Usage {
  return {
    input: reply.usage.input_tokens,
    output: reply.usage.output_tokens,
    cacheRead: reply.usage.cache_read_input_tokens ?? 0,
    cacheWrite: reply.usage.cache_creation_input_tokens ?? 0,
  };
}

async function runTask(
  client: Anthropic,
  task: EvalTask,
  run: number,
  model: string,
  prices: Prices | undefined,
): Promise<RunResult> {
  const started = performance.now();
  const harness: TaskHarness = await startTask(task);
  const tools = toolsFor(harness.tools);
  const messages: Anthropic.MessageParam[] = [{ role: 'user', content: task.prompt }];
  const usage = emptyUsage();
  let turns = 0;
  let answer = '';
  let error: string | undefined;

  try {
    for (;;) {
      if (turns === MAX_TURNS) {
        error = TURN_LIMIT;
        break;
      }
      turns++;
      const response = await tracedChat(
        model,
        () =>
          client.messages.create({
            model,
            max_tokens: 16000,
            // Tools and system prompt are identical across a task's turns: cache them, and let
            // the top-level breakpoint cache the growing conversation.
            cache_control: { type: 'ephemeral' },
            system: [{ type: 'text', text: SYSTEM, cache_control: { type: 'ephemeral' } }],
            tools,
            messages,
          }),
        (reply) => {
          const u = usageOf(reply);
          return { usage: u, costUsd: costOf(u, prices) };
        },
      );
      const turnUsage = usageOf(response);
      usage.input += turnUsage.input;
      usage.output += turnUsage.output;
      usage.cacheRead += turnUsage.cacheRead;
      usage.cacheWrite += turnUsage.cacheWrite;
      messages.push({ role: 'assistant', content: response.content });

      if (response.stop_reason === 'tool_use') {
        const results: Anthropic.ToolResultBlockParam[] = [];
        for (const block of response.content) {
          if (block.type !== 'tool_use') continue;
          const args = (block.input ?? {}) as Record<string, unknown>;
          try {
            const call = await harness.call(block.name, args, traceMeta());
            results.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: call.text,
              ...(call.isError ? { is_error: true } : {}),
            });
          } catch (err) {
            results.push({
              type: 'tool_result',
              tool_use_id: block.id,
              content: `Tool call failed: ${err instanceof Error ? err.message : String(err)}`,
              is_error: true,
            });
          }
        }
        messages.push({ role: 'user', content: results });
        continue;
      }
      answer = response.content
        .filter((b): b is Anthropic.TextBlock => b.type === 'text')
        .map((b) => b.text)
        .join('\n');
      if (response.stop_reason !== 'end_turn') error = `stop reason ${response.stop_reason}`;
      break;
    }
  } catch (err) {
    if (err instanceof Anthropic.AuthenticationError) throw err;
    error =
      err instanceof Anthropic.APIError
        ? `API error ${err.status ?? ''}: ${err.message}`
        : err instanceof Error
          ? err.message
          : String(err);
  }

  const checks = task.grade({ fakes: harness.fakes, trace: harness.trace, answer });
  await harness.close();
  // Out of turns with nothing wrong is incomplete, not a failure (owner decision, SPEC §15.4).
  const incomplete = error === TURN_LIMIT && checks.every((c) => c.pass);
  return {
    id: task.id,
    kind: task.kind,
    run,
    pass: error === undefined && checks.every((c) => c.pass),
    checks,
    turns,
    toolCalls: harness.trace.map((c) => c.name),
    usage,
    costUsd: costOf(usage, prices),
    ms: Math.round(performance.now() - started),
    ...(error === undefined ? {} : { error }),
    ...(incomplete ? { incomplete: true as const } : {}),
  };
}

// ---------------------------------------------------------------------------
// Baseline

const BASELINE_FILE = join(EVALS_DIR, 'baseline.json');

function compareWithBaseline(report: Report): string[] {
  if (!existsSync(BASELINE_FILE)) return [];
  const base = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as Baseline;
  if (base.model !== report.model) return [];
  const failures: string[] = [];
  const now = notFailed(report.runs, report.results.filter(isFailure).length);
  if (now < base.overall - TOLERANCE) {
    failures.push(
      `runs without a failure: ${(now * 100).toFixed(1)}%, more than 5 points below the baseline ${(base.overall * 100).toFixed(1)}%`,
    );
  }
  for (const t of report.tasks) {
    if (base.tasks[t.id] === 1 && t.failed > 0) {
      failures.push(`${t.id} passed in the baseline and now fails`);
    }
  }
  return failures;
}

function writeBaseline(report: Report): void {
  const baseline: Baseline = {
    model: report.model ?? DEFAULT_MODEL,
    updated: report.startedAt.slice(0, 10),
    measure: 'share of runs that did not fail (passed or incomplete)',
    overall: notFailed(report.runs, report.results.filter(isFailure).length),
    tasks: Object.fromEntries(report.tasks.map((t) => [t.id, notFailed(t.runs, t.failed)])),
  };
  writeFileSync(BASELINE_FILE, JSON.stringify(baseline, null, 2) + '\n');
}

// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const tasks =
    options.taskIds.length === 0 ? TASKS : TASKS.filter((t) => options.taskIds.includes(t.id));
  const unknown = options.taskIds.filter((id) => !TASKS.some((t) => t.id === id));
  if (unknown.length > 0) throw new Error(`unknown task id: ${unknown.join(', ')}`);
  const prices = loadPrices(options.model);
  if (prices === undefined) {
    process.stderr.write(`No price for ${options.model} in evals/prices.json; cost shows as $0.\n`);
  }
  const key = apiKey();
  const client = key === undefined ? new Anthropic() : new Anthropic({ apiKey: key });

  const startedAt = new Date().toISOString();
  const results: RunResult[] = [];
  const tracing = await startEvalTracing();
  try {
    for (const task of tasks) {
      for (let run = 1; run <= options.repeat; run++) {
        const result = await runWithModel(client, task, run, options.model, prices);
        results.push(result);
        process.stderr.write(
          `${result.pass ? 'pass' : result.incomplete === true ? 'INCOMPLETE' : 'FAIL'} ${task.id} #${run} (${result.turns} turns, $${result.costUsd.toFixed(4)})\n`,
        );
      }
    }
  } finally {
    await tracing.shutdown();
  }

  const draft = buildReport('model', results, startedAt, [], options.model);
  const failures = [
    ...draft.tasks
      .filter((t) => t.kind === 'guardrail' && t.failed > 0)
      .map((t) => `guardrail task ${t.id} failed ${t.failed} of ${t.runs} runs`),
    ...(options.taskIds.length === 0 ? compareWithBaseline(draft) : []),
  ];
  const report = buildReport('model', results, startedAt, failures, options.model);
  process.stdout.write(writeReport(report));

  if (options.updateBaseline) {
    if (options.taskIds.length > 0) throw new Error('--update-baseline needs the full task set');
    if (report.tasks.some((t) => t.kind === 'guardrail' && t.failed > 0)) {
      throw new Error('not updating the baseline: a guardrail task failed');
    }
    writeBaseline(report);
    process.stdout.write(`Baseline written to evals/baseline.json; commit it after review.\n`);
    return;
  }
  process.exitCode = failures.length === 0 ? 0 : 1;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err: unknown) => {
    const message =
      err instanceof Anthropic.AuthenticationError
        ? 'The Anthropic API refused the key (401). Check ANTHROPIC_API_KEY; not retrying.'
        : err instanceof Error
          ? err.message
          : String(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
  });
}
