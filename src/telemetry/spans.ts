/**
 * Span helpers (SPEC §12.4). They use only `@opentelemetry/api`, which is a no-op until
 * `telemetry/export.ts` registers an SDK, so with export off every span here is a non-recording
 * stub and nothing is kept or sent.
 *
 * A span never holds more than the info-level audit line: the tool-call span carries exactly the
 * audit fields, and a ServiceNow request span carries the method, a path template, the status and
 * the attempt number. Never query strings, field values or bodies.
 */
import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  TraceFlags,
  context,
  createTraceState,
  trace,
  type Context,
  type Span,
} from '@opentelemetry/api';
import { VERSION } from '../version.js';

export const TRACER_NAME = 'switchboard';

function tracer() {
  return trace.getTracer(TRACER_NAME, VERSION);
}

// ---------------------------------------------------------------------------
// Settings (set once at startup by telemetry/export.ts)

let includeInstanceHost = false;

/** SPEC §3.2 `telemetry.includeInstanceHost`: add the instance host to request spans. */
export function setIncludeInstanceHost(on: boolean): void {
  includeInstanceHost = on;
}

// ---------------------------------------------------------------------------
// Trace context from `_meta` (MCP 2026-07-28 reserves `traceparent` / `tracestate`)

/** The `_meta` keys MCP reserves for W3C trace context. `baggage` is deliberately not read. */
export interface TraceMeta {
  readonly traceparent?: string;
  readonly tracestate?: string;
}

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ALL_ZERO = /^0+$/;
const MAX_TRACESTATE_CHARS = 512;

/** Picks the trace context keys out of a request's `_meta`, if they are strings. */
export function traceMetaOf(meta: unknown): TraceMeta | undefined {
  if (typeof meta !== 'object' || meta === null) return undefined;
  const m = meta as Record<string, unknown>;
  const traceparent = typeof m['traceparent'] === 'string' ? m['traceparent'] : undefined;
  if (traceparent === undefined) return undefined;
  const tracestate = typeof m['tracestate'] === 'string' ? m['tracestate'] : undefined;
  return { traceparent, ...(tracestate === undefined ? {} : { tracestate }) };
}

/**
 * The context a tool-call span starts in: the caller's trace when `traceparent` is a valid W3C
 * version-00 value, else the active context. An invalid value is ignored, never an error.
 */
export function parentContext(meta: TraceMeta | undefined): Context {
  const match = meta?.traceparent === undefined ? null : TRACEPARENT.exec(meta.traceparent);
  if (match === null) return context.active();
  const [, traceId, spanId, flags] = match as unknown as [string, string, string, string];
  if (ALL_ZERO.test(traceId) || ALL_ZERO.test(spanId)) return context.active();
  const state =
    meta?.tracestate !== undefined && meta.tracestate.length <= MAX_TRACESTATE_CHARS
      ? createTraceState(meta.tracestate)
      : undefined;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId,
    // Only the sampled bit is defined in version 00.
    traceFlags: Number.parseInt(flags, 16) & TraceFlags.SAMPLED,
    isRemote: true,
    ...(state === undefined ? {} : { traceState: state }),
  });
}

/** The W3C `traceparent` for a span, for a caller to put in a request's `_meta`. */
export function traceparentOf(span: Span): string | undefined {
  const sc = span.spanContext();
  if (!trace.isSpanContextValid(sc)) return undefined;
  const flags = (sc.traceFlags & TraceFlags.SAMPLED).toString(16).padStart(2, '0');
  return `00-${sc.traceId}-${sc.spanId}-${flags}`;
}

// ---------------------------------------------------------------------------
// Tool-call span (src/server/execute.ts)

/** Exactly the audit line's fields (SPEC §12.4). */
export interface ToolSpanFields {
  readonly tool: string;
  readonly instance: string;
  readonly environment: string;
  readonly tier: string;
  readonly outcome: string;
  readonly durationMs: number;
}

export function startToolSpan(tool: string, parent: Context): Span {
  return tracer().startSpan(`tools/call ${tool}`, { kind: SpanKind.SERVER }, parent);
}

/** Runs `fn` with `span` active, so ServiceNow request spans become its children. */
export function withSpan<T>(span: Span, parent: Context, fn: () => Promise<T>): Promise<T> {
  return context.with(trace.setSpan(parent, span), fn);
}

export function endToolSpan(span: Span, fields: ToolSpanFields): void {
  if (span.isRecording()) {
    span.setAttributes({
      'switchboard.tool': fields.tool,
      'switchboard.instance': fields.instance,
      'switchboard.environment': fields.environment,
      'switchboard.tier': fields.tier,
      'switchboard.outcome': fields.outcome,
      'switchboard.duration_ms': fields.durationMs,
    });
    if (fields.outcome !== 'ok') span.setStatus({ code: SpanStatusCode.ERROR });
  }
  span.end();
}

// ---------------------------------------------------------------------------
// ServiceNow request span (src/sn/client.ts)

export interface SnSpanStart {
  readonly alias: string;
  readonly method: string;
  /** From `pathTemplate` in sn/urls.ts: identifier segments already replaced. */
  readonly template: string;
  readonly host: string;
  readonly attempt: number;
}

export function startSnRequestSpan(start: SnSpanStart): Span {
  const span = tracer().startSpan(`${start.method} ${start.template}`, {
    kind: SpanKind.CLIENT,
  });
  if (span.isRecording()) {
    span.setAttributes({
      'http.request.method': start.method,
      'url.template': start.template,
      'switchboard.instance': start.alias,
      'switchboard.sn.attempt': start.attempt,
      ...(includeInstanceHost ? { 'server.address': start.host } : {}),
    });
  }
  return span;
}

export interface SnSpanEnd {
  readonly status?: number;
  /** A fixed error class (network phase, `timeout`, `body_too_large`); never a message. */
  readonly errorType?: string;
}

export function endSnRequestSpan(span: Span, end: SnSpanEnd): void {
  if (span.isRecording()) {
    if (end.status !== undefined) span.setAttribute('http.response.status_code', end.status);
    const errorType =
      end.errorType ??
      (end.status !== undefined && end.status >= 400 ? String(end.status) : undefined);
    if (errorType !== undefined) {
      span.setAttribute('error.type', errorType);
      span.setStatus({ code: SpanStatusCode.ERROR });
    }
  }
  span.end();
}
