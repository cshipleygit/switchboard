/**
 * Opt-in OpenTelemetry trace export (SPEC §12.4, §3.2 `telemetry`).
 *
 * Off by default. Export is on only when the config names `telemetry.otlpEndpoint`, or the
 * standard `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` variables are
 * set, and `OTEL_SDK_DISABLED` isn't true. Only then are the SDK and exporter (optional
 * dependencies) imported; when they are missing the server warns and runs without export.
 * Spans go only to the endpoint the operator configured.
 */
import { context, trace } from '@opentelemetry/api';
import type { Logger } from '../logging/logger.js';
import { VERSION } from '../version.js';
import { setIncludeInstanceHost } from './spans.js';

export interface TelemetryConfig {
  readonly otlpEndpoint: string | null;
  readonly includeInstanceHost: boolean;
}

/** Where spans go: an explicit URL, or (no URL) the exporter's own `OTEL_EXPORTER_OTLP_*` lookup. */
export interface ExportTarget {
  readonly url?: string;
  /** What the startup log says about the target. Never a path, query or credential. */
  readonly describe: string;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value === undefined || value.trim() === '' ? undefined : value;
}

/** The OTLP/HTTP traces URL for a base endpoint: `<base>/v1/traces`. */
export function tracesUrl(base: string): string {
  const u = new URL(base);
  u.pathname = `${u.pathname.replace(/\/+$/, '')}/v1/traces`;
  return u.toString();
}

/** Decides whether export is on, and where to. `undefined` means off. */
export function exportTarget(
  config: TelemetryConfig,
  env: NodeJS.ProcessEnv,
): ExportTarget | undefined {
  if (nonEmpty(env['OTEL_SDK_DISABLED'])?.trim().toLowerCase() === 'true') return undefined;
  if (config.otlpEndpoint !== null) {
    return { url: tracesUrl(config.otlpEndpoint), describe: new URL(config.otlpEndpoint).origin };
  }
  if (
    nonEmpty(env['OTEL_EXPORTER_OTLP_TRACES_ENDPOINT']) !== undefined ||
    nonEmpty(env['OTEL_EXPORTER_OTLP_ENDPOINT']) !== undefined
  ) {
    return { describe: 'OTEL_EXPORTER_OTLP_* environment variables' };
  }
  return undefined;
}

/** The optional packages, loaded only when export is on. Tests pass stand-ins. */
export interface OtelModules {
  readonly sdk: typeof import('@opentelemetry/sdk-trace');
  readonly exporter: typeof import('@opentelemetry/exporter-trace-otlp-http');
  readonly contextManager: typeof import('@opentelemetry/context-async-hooks');
  readonly resources: typeof import('@opentelemetry/resources');
}

async function loadOtelModules(): Promise<OtelModules> {
  const [sdk, exporter, contextManager, resources] = await Promise.all([
    import('@opentelemetry/sdk-trace'),
    import('@opentelemetry/exporter-trace-otlp-http'),
    import('@opentelemetry/context-async-hooks'),
    import('@opentelemetry/resources'),
  ]);
  return { sdk, exporter, contextManager, resources };
}

export interface TelemetryHandle {
  /** True when an exporter is registered. */
  readonly exporting: boolean;
  /** Flushes pending spans and unregisters the SDK. Safe to call more than once. */
  shutdown(): Promise<void>;
}

const OFF: TelemetryHandle = { exporting: false, shutdown: () => Promise.resolve() };

export interface StartTelemetryOptions {
  readonly config: TelemetryConfig;
  readonly env: NodeJS.ProcessEnv;
  readonly logger: Logger;
  /** `service.name` on exported spans. Default `switchboard`. */
  readonly serviceName?: string;
  readonly load?: () => Promise<OtelModules>;
}

export async function startTelemetry(options: StartTelemetryOptions): Promise<TelemetryHandle> {
  setIncludeInstanceHost(options.config.includeInstanceHost);
  const target = exportTarget(options.config, options.env);
  if (target === undefined) return OFF;

  let modules: OtelModules;
  try {
    modules = await (options.load ?? loadOtelModules)();
  } catch {
    options.logger.warn(
      'trace export is configured but the OpenTelemetry packages are not installed; running without it',
    );
    return OFF;
  }

  const exporter = new modules.exporter.OTLPTraceExporter(
    target.url === undefined ? {} : { url: target.url },
  );
  const provider = new modules.sdk.TracerProvider({
    resource: modules.resources.resourceFromAttributes({
      'service.name': options.serviceName ?? 'switchboard',
      'service.version': VERSION,
    }),
    spanProcessors: [new modules.sdk.BatchSpanProcessor({ exporter })],
  });
  const contextManager = new modules.contextManager.AsyncLocalStorageContextManager().enable();
  context.setGlobalContextManager(contextManager);
  trace.setGlobalTracerProvider(provider);
  options.logger.info('trace export on', { target: target.describe });

  let stopped = false;
  return {
    exporting: true,
    shutdown: async () => {
      if (stopped) return;
      stopped = true;
      try {
        await provider.shutdown();
      } catch {
        options.logger.warn('trace export: some spans could not be sent at shutdown');
      }
      trace.disable();
      context.disable();
    },
  };
}
