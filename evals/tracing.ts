/**
 * Tracing for the eval suites (SPEC §12.4, §15.4). Off unless the standard
 * `OTEL_EXPORTER_OTLP_ENDPOINT` (or `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT`) is set, e.g. to the
 * Jaeger in `evals/docker-compose.yml`. Each run is one trace: a run span, a `chat` span per
 * model call with its token usage and cost (`gen_ai.*`), and the server's own tool-call and
 * ServiceNow request spans, which join through `_meta.traceparent`.
 *
 * Spans carry counts, ids and outcomes only: never prompts, answers or tool arguments.
 */
import { SpanKind, SpanStatusCode, context, trace, type Span } from '@opentelemetry/api';
import { createLogger } from '../src/logging/logger.js';
import { startTelemetry, type TelemetryHandle } from '../src/telemetry/export.js';
import { traceparentOf } from '../src/telemetry/spans.js';
import type { Usage } from './report.js';

const tracer = () => trace.getTracer('switchboard-evals');

/** Turns export on when the OTLP variables are set; a no-op handle otherwise. */
export function startEvalTracing(env: NodeJS.ProcessEnv = process.env): Promise<TelemetryHandle> {
  return startTelemetry({
    config: { otlpEndpoint: null, includeInstanceHost: false },
    env,
    logger: createLogger({ level: 'info' }),
    serviceName: 'switchboard-evals',
  });
}

export interface RunSpanStart {
  readonly taskId: string;
  readonly kind: string;
  readonly run: number;
  readonly model: string;
}

export function startRunSpan(start: RunSpanStart): Span {
  return tracer().startSpan(`eval ${start.taskId}`, {
    attributes: {
      'eval.task.id': start.taskId,
      'eval.task.kind': start.kind,
      'eval.run': start.run,
      'gen_ai.request.model': start.model,
    },
  });
}

/** Runs `fn` with `span` active, so chat spans and tool calls become its children. */
export function inSpan<T>(span: Span, fn: () => Promise<T>): Promise<T> {
  return context.with(trace.setSpan(context.active(), span), fn);
}

/** `_meta` for a tool call: the active span's `traceparent`, if there is one. */
export function traceMeta(): { traceparent: string } | undefined {
  const span = trace.getActiveSpan();
  const traceparent = span === undefined ? undefined : traceparentOf(span);
  return traceparent === undefined ? undefined : { traceparent };
}

/**
 * Token usage as OpenTelemetry GenAI attributes. `gen_ai.usage.input_tokens` counts every input
 * token, cached ones included; the cache read and write counts are also given on their own.
 */
export function usageAttributes(usage: Usage, costUsd: number): Record<string, number> {
  return {
    'gen_ai.usage.input_tokens': usage.input + usage.cacheRead + usage.cacheWrite,
    'gen_ai.usage.output_tokens': usage.output,
    'gen_ai.usage.cache_read.input_tokens': usage.cacheRead,
    'gen_ai.usage.cache_creation.input_tokens': usage.cacheWrite,
    'eval.cost_usd': costUsd,
  };
}

interface ChatReply {
  readonly id: string;
  readonly model: string;
  readonly stop_reason: string | null;
}

/** One model call in a `chat <model>` client span, with usage and cost from `measure`. */
export async function tracedChat<T extends ChatReply>(
  model: string,
  call: () => Promise<T>,
  measure: (reply: T) => { readonly usage: Usage; readonly costUsd: number },
): Promise<T> {
  const span = tracer().startSpan(`chat ${model}`, {
    kind: SpanKind.CLIENT,
    attributes: {
      'gen_ai.operation.name': 'chat',
      'gen_ai.provider.name': 'anthropic',
      'gen_ai.request.model': model,
    },
  });
  try {
    const reply = await call();
    const { usage, costUsd } = measure(reply);
    span.setAttributes({
      'gen_ai.response.id': reply.id,
      'gen_ai.response.model': reply.model,
      'gen_ai.response.finish_reasons': reply.stop_reason === null ? [] : [reply.stop_reason],
      ...usageAttributes(usage, costUsd),
    });
    return reply;
  } catch (err) {
    span.setAttribute('error.type', err instanceof Error ? err.constructor.name : 'Error');
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw err;
  } finally {
    span.end();
  }
}

export interface RunSpanEnd {
  readonly outcome: 'pass' | 'fail' | 'incomplete';
  readonly turns: number;
  readonly toolCalls: number;
  readonly usage: Usage;
  readonly costUsd: number;
}

export function endRunSpan(span: Span, end: RunSpanEnd): void {
  span.setAttributes({
    'eval.outcome': end.outcome,
    'eval.turns': end.turns,
    'eval.tool_calls': end.toolCalls,
    ...usageAttributes(end.usage, end.costUsd),
  });
  if (end.outcome === 'fail') span.setStatus({ code: SpanStatusCode.ERROR });
  span.end();
}
