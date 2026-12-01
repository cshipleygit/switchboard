/**
 * The per-call pipeline (SPEC §2.3): re-parse the arguments, resolve the instance, run the
 * permission gate (tiers, production rules, confirmation), call the handler, shape the result,
 * and write one audit line.
 */
import type { Tier } from '../config/schema.js';
import { confirmationRequired, formatSummary } from '../permissions/confirm.js';
import { lacksRequiredRoles, missingRoleHint } from '../permissions/roles.js';
import { assertTiers } from '../permissions/tiers.js';
import { redactString } from '../logging/redact.js';
import { SnError } from '../sn/errors.js';
import {
  endToolSpan,
  parentContext,
  startToolSpan,
  withSpan,
  type TraceMeta,
} from '../telemetry/spans.js';
import type { GateInput, GateStop, ToolArgs, ToolContext, ToolDefinition } from './define-tool.js';
import { isGateStop } from './define-tool.js';
import {
  confirmationResult,
  errorResult,
  successResult,
  toSnError,
  type ToolCallResult,
} from './results.js';
import type { InstanceRuntime, ServerRuntime } from './runtime.js';

/** What the pipeline needs from the SDK's per-request context. */
export interface CallEnvironment {
  readonly signal: AbortSignal;
  /** The client declared form elicitation for this request (or connection, on 2025-era). */
  readonly clientSupportsElicitation: boolean;
  /** On an MRTR retry: the echoed request state (raw string) and the `confirm` response. */
  readonly retry?: { readonly requestState: string; readonly response: unknown };
  /** W3C trace context from the request's `_meta` (SPEC §12.4), if the client sent one. */
  readonly traceMeta?: TraceMeta;
}

/** Either a tool result, or an MRTR elicitation round the SDK layer turns into `inputRequired`. */
export type CallOutcome =
  | { readonly kind: 'result'; readonly result: ToolCallResult }
  | {
      readonly kind: 'elicit';
      readonly inputKey: string;
      readonly message: string;
      readonly requestedSchema: Readonly<Record<string, unknown>>;
      readonly requestState: string;
    };

/** The first non-read tier, which decides whether production confirmation applies. */
function decisiveTier(tiers: readonly Tier[]): Tier {
  return tiers.find((t) => t !== 'read') ?? 'read';
}

function gateFor(
  def: ToolDefinition,
  args: ToolArgs,
  instance: InstanceRuntime,
  runtime: ServerRuntime,
  env: CallEnvironment,
): (input: GateInput) => GateStop | undefined {
  return (input) => {
    assertTiers(instance.tierState, input.tiers);
    const needed = confirmationRequired({
      tier: decisiveTier(input.tiers),
      environment: instance.environment,
      alwaysConfirm: input.alwaysConfirm === true,
    });
    if (!needed) return undefined;
    if (input.summary === undefined) {
      throw new Error(`${def.name}: a confirmation is needed but the tool gave no summary`);
    }
    const summary = formatSummary({
      ...input.summary(),
      tool: def.name,
      alias: instance.alias,
      environment: instance.environment,
    });
    const decision = runtime.confirmations.check({
      tool: def.name,
      instance: instance.alias,
      args,
      summary,
      clientSupportsElicitation: env.clientSupportsElicitation,
      ...(env.retry === undefined ? {} : { retry: env.retry }),
    });
    switch (decision.kind) {
      case 'proceed':
        return undefined;
      case 'token_required':
        return {
          kind: 'gate_stop',
          outcome: { type: 'token_required', data: { ...decision.result } },
        };
      case 'declined':
        return { kind: 'gate_stop', outcome: { type: 'declined', data: { ...decision.result } } };
      case 'elicit':
        return {
          kind: 'gate_stop',
          outcome: {
            type: 'elicit',
            message: decision.request.message,
            requestedSchema: decision.request.requestedSchema,
            inputKey: decision.inputKey,
            requestState: decision.requestState,
          },
        };
    }
  };
}

function stopOutcome(stop: GateStop): CallOutcome {
  const o = stop.outcome;
  if (o.type === 'elicit') {
    return {
      kind: 'elicit',
      inputKey: o.inputKey,
      message: o.message,
      requestedSchema: o.requestedSchema,
      requestState: o.requestState,
    };
  }
  return { kind: 'result', result: confirmationResult(o.data) };
}

/** SPEC §7.7: a 403 on a tool whose required roles the identity is known to lack names them. */
function withRoleHint(
  err: SnError,
  def: ToolDefinition,
  instance: InstanceRuntime | undefined,
): SnError {
  if (err.code !== 'SN_FORBIDDEN' || instance === undefined) return err;
  if (!lacksRequiredRoles(instance.roles, def.requiredRoles)) return err;
  return new SnError(err.code, err.message, {
    ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }),
    ...(err.snError === undefined ? {} : { snError: err.snError }),
    ...(err.data === undefined ? {} : { data: err.data }),
    hint: missingRoleHint(instance.alias, def.requiredRoles as readonly string[]),
  });
}

export async function executeTool(
  def: ToolDefinition,
  rawArgs: unknown,
  runtime: ServerRuntime,
  env: CallEnvironment,
): Promise<CallOutcome> {
  const started = Date.now();
  let instance: InstanceRuntime | undefined;
  let outcome = 'ok';
  // SPEC §12.4: a span opened and closed with the audit line, carrying only its fields.
  const parent = parentContext(env.traceMeta);
  const span = startToolSpan(def.name, parent);
  try {
    const args = def.parse(rawArgs);
    const alias = typeof args['instance'] === 'string' ? args['instance'] : undefined;
    instance = runtime.instance(alias);
    const gate = gateFor(def, args, instance, runtime, env);

    if (def.tier !== 'by_table') {
      const summary = def.summary;
      const resolved = instance;
      const stop = gate({
        tiers: [def.tier],
        alwaysConfirm: def.alwaysConfirm,
        ...(summary === undefined ? {} : { summary: () => summary(args, resolved) }),
      });
      if (stop !== undefined) {
        outcome = stop.outcome.type;
        return stopOutcome(stop);
      }
    }

    const ctx: ToolContext = {
      runtime,
      instance,
      logger: runtime.logger.child({ tool: def.name, instance: instance.alias }),
      signal: env.signal,
      gate,
    };
    const data = await withSpan(span, parent, () => def.handler(args, ctx));
    if (isGateStop(data)) {
      outcome = data.outcome.type;
      return stopOutcome(data);
    }
    return { kind: 'result', result: successResult(data, runtime.config.limits.maxResultBytes) };
  } catch (err) {
    const known = toSnError(err);
    if (known === undefined) {
      outcome = 'INTERNAL_ERROR';
      runtime.logger.error('tool failed unexpectedly', { tool: def.name, err });
      const failure = new SnError(
        'INTERNAL_ERROR',
        `switchboard hit an internal error in ${def.name}.`,
        {
          hint: 'This is a switchboard bug, not a ServiceNow error. The server log has details.',
        },
      );
      return { kind: 'result', result: errorResult(failure) };
    }
    const error = withRoleHint(known, def, instance);
    outcome = error.code;
    return { kind: 'result', result: errorResult(error) };
  } finally {
    const audit = {
      tool: def.name,
      instance: instance?.alias ?? '-',
      environment: instance?.environment ?? '-',
      tier: def.tier,
      outcome: redactString(outcome),
      durationMs: Date.now() - started,
    };
    runtime.logger.audit(audit);
    endToolSpan(span, audit);
  }
}
