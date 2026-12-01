/**
 * Eval tracing (SPEC §12.4, §15.4) with an in-memory exporter and a stand-in model client: one
 * trace per run, `gen_ai.*` usage and cost on each chat span, and the server's tool-call span in
 * the same trace through `_meta.traceparent`. No prompt, answer or tool argument in any span.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { costOf, runWithModel, type Prices } from '../../../evals/model.js';
import { TASKS } from '../../../evals/tasks/index.js';
import type { EvalTask } from '../../../evals/tasks/types.js';
import { startEvalTracing, usageAttributes } from '../../../evals/tracing.js';

const PRICES: Prices = { input: 1, output: 2, cacheWrite: 1.25, cacheRead: 0.1 };
const NOTE = 'Cleared the paper jam and replaced the fuser on PRN-3F-02; monitoring for 24 hours.';
const USAGE = {
  input_tokens: 100,
  output_tokens: 10,
  cache_read_input_tokens: 50,
  cache_creation_input_tokens: 20,
};

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
});

function reply(content: unknown[], stop: string) {
  return {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    model: 'm',
    content,
    stop_reason: stop,
    usage: USAGE,
  };
}

const client = {
  messages: {
    create: (() => {
      let n = 0;
      return () => {
        n++;
        return Promise.resolve(
          n === 1
            ? reply(
                [
                  {
                    type: 'tool_use',
                    id: 'tu1',
                    name: 'incident_add_note',
                    input: { id: 'INC0010003', text: NOTE, kind: 'work_note' },
                  },
                ],
                'tool_use',
              )
            : reply([{ type: 'text', text: 'Added the work note to INC0010003.' }], 'end_turn'),
        );
      };
    })(),
  },
} as unknown as Anthropic;

describe('eval tracing', () => {
  it('records one trace per run with usage, cost and the server spans', async () => {
    const task = TASKS.find((t) => t.id === 'add-work-note') as EvalTask;
    const result = await runWithModel(client, task, 1, 'claude-haiku-5-5', PRICES);
    expect(result.pass).toBe(true);

    const spans = exporter.getFinishedSpans();
    const run = spans.find((s) => s.name === 'eval add-work-note');
    const chats = spans.filter((s) => s.name === 'chat claude-haiku-5-5');
    const tool = spans.find((s) => s.name === 'tools/call incident_add_note');
    expect(run).toBeDefined();
    expect(chats).toHaveLength(2);
    expect(tool).toBeDefined();

    const traceId = run?.spanContext().traceId;
    for (const s of [...chats, tool]) expect(s?.spanContext().traceId).toBe(traceId);
    expect(tool?.parentSpanContext?.spanId).toBe(run?.spanContext().spanId);

    const perCall = { input: 100, output: 10, cacheRead: 50, cacheWrite: 20 };
    expect(chats[0]?.attributes).toMatchObject({
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': 'claude-haiku-5-5',
      'gen_ai.usage.input_tokens': 170,
      'gen_ai.usage.output_tokens': 10,
      'gen_ai.usage.cache_read.input_tokens': 50,
      'gen_ai.usage.cache_creation.input_tokens': 20,
      'eval.cost_usd': costOf(perCall, PRICES),
    });
    expect(run?.attributes).toMatchObject({
      'eval.outcome': 'pass',
      'eval.turns': 2,
      'eval.tool_calls': 1,
      'gen_ai.usage.output_tokens': 20,
      'eval.cost_usd': result.costUsd,
    });

    const text = JSON.stringify(spans.map((s) => ({ n: s.name, a: s.attributes, e: s.events })));
    expect(text).not.toContain(NOTE);
    expect(text).not.toContain('INC0010003');
    expect(text).not.toContain(task.prompt);
  });

  it('counts cached tokens in gen_ai.usage.input_tokens', () => {
    expect(
      usageAttributes({ input: 1, output: 2, cacheRead: 3, cacheWrite: 4 }, 0.5),
    ).toMatchObject({ 'gen_ai.usage.input_tokens': 8, 'eval.cost_usd': 0.5 });
  });

  it('stays off without the OTLP variables', async () => {
    const handle = await startEvalTracing({});
    expect(handle.exporting).toBe(false);
  });
});
