import { trace } from '@opentelemetry/api';
import { describe, expect, it, vi } from 'vitest';
import {
  exportTarget,
  startTelemetry,
  tracesUrl,
  type OtelModules,
} from '../../../src/telemetry/export.js';
import { captureLogger } from '../../helpers/mcp.js';

const OFF = { otlpEndpoint: null, includeInstanceHost: false };

describe('exportTarget', () => {
  it('is off with nothing configured', () => {
    expect(exportTarget(OFF, {})).toBeUndefined();
    expect(exportTarget(OFF, { OTEL_EXPORTER_OTLP_ENDPOINT: '  ' })).toBeUndefined();
  });

  it('uses the config endpoint, with /v1/traces appended', () => {
    expect(exportTarget({ ...OFF, otlpEndpoint: 'http://localhost:4318' }, {})).toEqual({
      url: 'http://localhost:4318/v1/traces',
      describe: 'http://localhost:4318',
    });
    expect(tracesUrl('https://otel.example.com/base/')).toBe(
      'https://otel.example.com/base/v1/traces',
    );
  });

  it('leaves the standard variables to the exporter', () => {
    expect(exportTarget(OFF, { OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' })).toEqual({
      describe: 'OTEL_EXPORTER_OTLP_* environment variables',
    });
    expect(
      exportTarget(OFF, { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: 'http://localhost:4318/v1/traces' }),
    ).toBeDefined();
  });

  it('OTEL_SDK_DISABLED=true wins over everything', () => {
    expect(
      exportTarget(
        { ...OFF, otlpEndpoint: 'http://localhost:4318' },
        { OTEL_SDK_DISABLED: 'TRUE', OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' },
      ),
    ).toBeUndefined();
  });
});

describe('startTelemetry', () => {
  it('loads no exporter or SDK when export is off (the default)', async () => {
    const load = vi.fn<() => Promise<OtelModules>>();
    const handle = await startTelemetry({
      config: OFF,
      env: {},
      logger: captureLogger().logger,
      load,
    });
    expect(handle.exporting).toBe(false);
    expect(load).not.toHaveBeenCalled();
    expect(trace.getTracer('t').startSpan('s').isRecording()).toBe(false);
  });

  it('warns and runs without export when the optional packages are missing', async () => {
    const log = captureLogger();
    const handle = await startTelemetry({
      config: { ...OFF, otlpEndpoint: 'http://localhost:4318' },
      env: {},
      logger: log.logger,
      load: () => Promise.reject(new Error('Cannot find package')),
    });
    expect(handle.exporting).toBe(false);
    const warned = log
      .records()
      .some((l) => l['level'] === 'warn' && /not installed/.test(String(l['msg'])));
    expect(warned).toBe(true);
  });

  it('registers the SDK when on, and unregisters it at shutdown', async () => {
    const log = captureLogger();
    const handle = await startTelemetry({
      config: { ...OFF, otlpEndpoint: 'http://localhost:4318' },
      env: {},
      logger: log.logger,
    });
    expect(handle.exporting).toBe(true);
    // Started but never ended, so nothing is queued and shutdown sends nothing.
    expect(trace.getTracer('t').startSpan('s').isRecording()).toBe(true);
    expect(log.lines.join('\n')).toContain('http://localhost:4318');
    await handle.shutdown();
    await handle.shutdown();
    expect(trace.getTracer('t').startSpan('s').isRecording()).toBe(false);
  });
});
