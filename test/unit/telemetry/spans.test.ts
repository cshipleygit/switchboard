import { ROOT_CONTEXT, context, trace } from '@opentelemetry/api';
import { describe, expect, it } from 'vitest';
import {
  parentContext,
  startToolSpan,
  traceMetaOf,
  traceparentOf,
} from '../../../src/telemetry/spans.js';

const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const SPAN_ID = '00f067aa0ba902b7';
const VALID = `00-${TRACE_ID}-${SPAN_ID}-01`;

describe('traceMetaOf', () => {
  it('picks traceparent and tracestate strings out of _meta', () => {
    expect(traceMetaOf({ traceparent: VALID, tracestate: 'a=1', other: 'x' })).toEqual({
      traceparent: VALID,
      tracestate: 'a=1',
    });
    expect(traceMetaOf({ traceparent: VALID, tracestate: 7 })).toEqual({ traceparent: VALID });
  });

  it('returns nothing without a string traceparent', () => {
    expect(traceMetaOf(undefined)).toBeUndefined();
    expect(traceMetaOf({ tracestate: 'a=1' })).toBeUndefined();
    expect(traceMetaOf({ traceparent: 42 })).toBeUndefined();
  });
});

describe('parentContext', () => {
  it('joins a valid version-00 traceparent as a remote parent', () => {
    const ctx = parentContext({ traceparent: VALID, tracestate: 'vendor=abc' });
    const sc = trace.getSpanContext(ctx);
    expect(sc).toMatchObject({ traceId: TRACE_ID, spanId: SPAN_ID, traceFlags: 1, isRemote: true });
    expect(sc?.traceState?.get('vendor')).toBe('abc');
  });

  it('keeps only the sampled flag', () => {
    const sc = trace.getSpanContext(parentContext({ traceparent: `00-${TRACE_ID}-${SPAN_ID}-03` }));
    expect(sc?.traceFlags).toBe(1);
  });

  it('ignores invalid values and falls back to the active context', () => {
    for (const bad of [
      `01-${TRACE_ID}-${SPAN_ID}-01`,
      `00-${'0'.repeat(32)}-${SPAN_ID}-01`,
      `00-${TRACE_ID}-${'0'.repeat(16)}-01`,
      `00-${TRACE_ID.toUpperCase()}-${SPAN_ID}-01`,
      `00-${TRACE_ID}-${SPAN_ID}-01-extra`,
      'not a traceparent',
    ]) {
      expect(trace.getSpanContext(parentContext({ traceparent: bad })), bad).toBeUndefined();
    }
    expect(parentContext(undefined)).toBe(context.active());
  });
});

describe('with no SDK registered (export off)', () => {
  it('spans are non-recording stubs', () => {
    const span = startToolSpan('incident_get', ROOT_CONTEXT);
    expect(span.isRecording()).toBe(false);
    span.end();
  });

  it('a remote parent still gives a traceparent to pass on', () => {
    const span = startToolSpan('incident_get', parentContext({ traceparent: VALID }));
    expect(traceparentOf(span)).toBe(VALID);
    expect(traceparentOf(startToolSpan('incident_get', ROOT_CONTEXT))).toBeUndefined();
  });
});
