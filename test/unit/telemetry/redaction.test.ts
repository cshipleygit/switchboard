/**
 * SPEC §12.4: a span never holds more than the info-level audit line. Real tool calls through the
 * MCP server against a mocked instance, with an in-memory exporter registered: no secret, field
 * value, query, sys_id or instance host may appear in any exported span.
 */
import { context, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import {
  InMemorySpanExporter,
  SimpleSpanProcessor,
  TracerProvider,
  type ReadableSpan,
} from '@opentelemetry/sdk-trace';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { setIncludeInstanceHost } from '../../../src/telemetry/spans.js';
import { createWriteEnv, reply, type WriteEnv } from '../../helpers/generic-write.js';
import { MOCK_AUTH_HEADER } from '../../helpers/mock-sn.js';

const RECORD_ID = '7'.repeat(32);
const FIELD_VALUE = 'SYNTH-FIELD-VALUE-7731';
const QUERY_VALUE = 'SYNTH-QUERY-VALUE-4410';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const CALLER_SPAN = '00f067aa0ba902b7';

const exporter = new InMemorySpanExporter();
const provider = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });

beforeAll(() => {
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  trace.setGlobalTracerProvider(provider);
});

afterEach(() => {
  exporter.reset();
  setIncludeInstanceHost(false);
});

afterAll(async () => {
  await provider.shutdown();
  trace.disable();
  context.disable();
});

async function env(): Promise<WriteEnv> {
  const e = await createWriteEnv({ tiers: ['write'] });
  e.on(({ method, url }) => {
    if (url.pathname === '/api/now/table/incident' && method === 'POST') {
      return reply({ result: { sys_id: RECORD_ID, short_description: FIELD_VALUE } }, 201);
    }
    if (url.pathname === `/api/now/table/incident/${RECORD_ID}`) {
      return reply({ result: { sys_id: RECORD_ID, short_description: FIELD_VALUE } });
    }
    if (url.pathname === '/api/now/table/incident') {
      return reply({ result: [{ sys_id: RECORD_ID, short_description: FIELD_VALUE }] });
    }
    return undefined;
  });
  return e;
}

/** Everything a span would carry to a backend. */
function exported(span: ReadableSpan): string {
  return JSON.stringify({
    name: span.name,
    attributes: span.attributes,
    events: span.events,
    status: span.status,
    links: span.links,
  });
}

const toolSpans = () => exporter.getFinishedSpans().filter((s) => s.name.startsWith('tools/call'));
const snSpans = () => exporter.getFinishedSpans().filter((s) => !s.name.startsWith('tools/call'));

describe('trace spans (export on)', () => {
  it('hold no secret, field value, query, sys_id or host', async () => {
    const e = await env();
    try {
      expect(
        (
          await e.call('table_create', {
            table: 'incident',
            fields: { short_description: FIELD_VALUE },
          })
        ).isError,
      ).toBe(false);
      expect((await e.call('table_get', { table: 'incident', sysId: RECORD_ID })).isError).toBe(
        false,
      );
      expect(
        (
          await e.call('table_query', {
            table: 'incident',
            query: `short_description=${QUERY_VALUE}`,
          })
        ).isError,
      ).toBe(false);
    } finally {
      await e.close();
    }

    const spans = exporter.getFinishedSpans();
    expect(toolSpans().map((s) => s.name)).toEqual([
      'tools/call table_create',
      'tools/call table_get',
      'tools/call table_query',
    ]);
    expect(snSpans().map((s) => s.name)).toContain('POST /api/now/table/{table}');
    expect(snSpans().map((s) => s.name)).toContain('GET /api/now/table/{table}/{sys_id}');

    const forbidden = [
      MOCK_AUTH_HEADER,
      Buffer.from(MOCK_AUTH_HEADER.replace('Basic ', ''), 'base64').toString('utf8'),
      FIELD_VALUE,
      QUERY_VALUE,
      RECORD_ID,
      'sysparm_',
      'example1.service-now.com',
    ];
    for (const span of spans) {
      const text = exported(span);
      for (const value of forbidden)
        expect(text, `${span.name} holds ${value}`).not.toContain(value);
    }
  });

  it('the tool-call span has exactly the audit fields; request spans are its children', async () => {
    const e = await env();
    try {
      await e.call('table_get', { table: 'incident', sysId: RECORD_ID });
    } finally {
      await e.close();
    }
    const [tool] = toolSpans();
    expect(Object.keys(tool?.attributes ?? {}).sort()).toEqual([
      'switchboard.duration_ms',
      'switchboard.environment',
      'switchboard.instance',
      'switchboard.outcome',
      'switchboard.tier',
      'switchboard.tool',
    ]);
    expect(tool?.attributes).toMatchObject({
      'switchboard.tool': 'table_get',
      'switchboard.instance': 'dev',
      'switchboard.outcome': 'ok',
    });
    const children = snSpans().filter(
      (s) => s.parentSpanContext?.spanId === tool?.spanContext().spanId,
    );
    expect(children.length).toBeGreaterThan(0);
    for (const child of children) {
      expect(child.attributes['switchboard.sn.attempt']).toBe(1);
      expect(child.attributes['http.response.status_code']).toBe(200);
      expect(child.attributes['server.address']).toBeUndefined();
    }
  });

  it('marks a failed call as an error with its outcome code', async () => {
    const e = await env();
    try {
      await e.error('table_create', {
        table: 'incident',
        fields: { short_description: 'x' },
        instance: 'nope',
      });
    } finally {
      await e.close();
    }
    const [tool] = toolSpans();
    expect(tool?.status.code).toBe(2);
    expect(tool?.attributes['switchboard.outcome']).not.toBe('ok');
  });

  it("joins the caller's trace from _meta.traceparent", async () => {
    const e = await env();
    try {
      await e.harness.client.callTool({
        name: 'table_get',
        arguments: { table: 'incident', sysId: RECORD_ID },
        _meta: { traceparent: `00-${TRACE_ID}-${CALLER_SPAN}-01` },
      });
    } finally {
      await e.close();
    }
    const [tool] = toolSpans();
    expect(tool?.spanContext().traceId).toBe(TRACE_ID);
    expect(tool?.parentSpanContext?.spanId).toBe(CALLER_SPAN);
    // Startup requests (role discovery) come before any tool call and have their own traces.
    const children = snSpans().filter(
      (s) => s.parentSpanContext?.spanId === tool?.spanContext().spanId,
    );
    expect(children.length).toBeGreaterThan(0);
    for (const s of children) expect(s.spanContext().traceId).toBe(TRACE_ID);
  });

  it('adds the instance host only when includeInstanceHost is on', async () => {
    setIncludeInstanceHost(true);
    const e = await env();
    try {
      await e.call('table_get', { table: 'incident', sysId: RECORD_ID });
    } finally {
      await e.close();
    }
    const hosts = snSpans().map((s) => s.attributes['server.address']);
    expect(hosts.length).toBeGreaterThan(0);
    expect(new Set(hosts)).toEqual(new Set(['example1.service-now.com']));
  });
});
