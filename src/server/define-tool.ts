/**
 * Tool definitions (SPEC §2.5, §8 annotations, §17 descriptions).
 *
 * `defineTool` checks a tool at module load (name, ≤ 400-char description, a `.describe()` on
 * every input), derives its MCP annotations from its tier, adds `confirmToken` to the inputs of
 * tools that can need confirmation, and erases the argument type so tools of every shape can
 * share one registry. The handler always receives arguments re-parsed with the tool's own
 * schema (SPEC §2.3 step 1).
 */
import * as z from 'zod/v4';
import type { Tier } from '../config/schema.js';
import type { Logger } from '../logging/logger.js';
import {
  CONFIRMATION_DESCRIPTION_NOTE,
  CONFIRM_TOKEN_ARG,
  type ConfirmationSummaryInput,
} from '../permissions/confirm.js';
import type { ToolDescriptor, ToolGroup, ToolTier } from '../permissions/profiles.js';
import { SnError } from '../sn/errors.js';
import type { InstanceRuntime, ServerRuntime } from './runtime.js';

export const MAX_DESCRIPTION_CHARS = 400;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;

/** The shared `instance` input (SPEC §8: `instance?` on every tool). */
export const instanceInput = z
  .string()
  .max(64)
  .optional()
  .describe(
    'Instance alias from the config (see instance_list). Defaults to the default instance.',
  );

/** What the confirmation summary says, minus the parts the framework fills in. */
export type SummaryParts = Omit<ConfirmationSummaryInput, 'tool' | 'alias' | 'environment'>;

/** MCP tool annotations (MCP-TOOLS). */
export interface ToolAnnotations {
  readonly title: string;
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: false;
}

/** A gate result that stops the call and answers with it instead (SPEC §6.5). */
export interface GateStop {
  readonly kind: 'gate_stop';
  readonly outcome:
    | { readonly type: 'token_required'; readonly data: Readonly<Record<string, unknown>> }
    | { readonly type: 'declined'; readonly data: Readonly<Record<string, unknown>> }
    | {
        readonly type: 'elicit';
        readonly message: string;
        readonly requestedSchema: Readonly<Record<string, unknown>>;
        readonly inputKey: string;
        readonly requestState: string;
      };
}

export function isGateStop(value: unknown): value is GateStop {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { kind?: unknown }).kind === 'gate_stop'
  );
}

export interface GateInput {
  /** Every tier the call needs (all must be active), e.g. `['atf', 'elevated']`. */
  readonly tiers: readonly Tier[];
  /** Confirm on every environment (deletes, SPEC §6.5 list). */
  readonly alwaysConfirm?: boolean;
  /** Built only when a confirmation is needed. */
  readonly summary?: () => SummaryParts;
}

/** Structured tool output. It becomes `structuredContent` and the text rendering. */
export type ToolData = Readonly<Record<string, unknown>>;

export interface ToolContext {
  readonly runtime: ServerRuntime;
  /** The resolved `instance` argument (or the default instance). */
  readonly instance: InstanceRuntime;
  readonly logger: Logger;
  readonly signal: AbortSignal;
  /**
   * Permission gate for tools whose tier depends on the call (generic table writes): checks the
   * tiers and production rules (throws `TIER_DISABLED` / `PRODUCTION_BLOCKED`), then asks for
   * confirmation when needed. Returns a stop to hand back, or `undefined` to carry on.
   * Tools with a static tier are gated by the framework before the handler runs.
   */
  gate(input: GateInput): GateStop | undefined;
}

export interface ToolSpec<S extends z.ZodObject> {
  readonly name: string;
  readonly title: string;
  /** Model-facing, ≤ 400 characters including any note the framework appends. */
  readonly description: string;
  readonly group: ToolGroup;
  /** Static tier, or `by_table` for generic writes classified at call time. */
  readonly tier: ToolTier;
  readonly inputSchema: S;
  /** Any-of roles (SPEC §6.2). Domain tools only, and only from PDI ACL metadata. */
  readonly requiredRoles?: readonly string[];
  /** Needs confirmation on every environment (SPEC §6.5 list). */
  readonly alwaysConfirm?: boolean;
  /** Deletes or otherwise can't be undone (sets `destructiveHint`). */
  readonly destructive?: boolean;
  /** Confirmation summary for a static-tier tool that writes. */
  readonly summary?: (args: z.output<S>, instance: InstanceRuntime) => SummaryParts;
  readonly handler: (args: z.output<S>, ctx: ToolContext) => Promise<ToolData | GateStop>;
}

/** Arguments after re-parsing: an object of the tool's own shape. */
export type ToolArgs = Readonly<Record<string, unknown>>;

export interface ToolDefinition extends ToolDescriptor {
  readonly title: string;
  /** The final description, with any confirmation note. */
  readonly description: string;
  readonly annotations: ToolAnnotations;
  /** The final input schema (with `confirmToken` where it applies). */
  readonly inputSchema: z.ZodObject;
  readonly alwaysConfirm: boolean;
  /** Re-parses raw arguments with the tool's schema. Throws `VALIDATION_ERROR`. */
  parse(raw: unknown): ToolArgs;
  readonly summary: ((args: ToolArgs, instance: InstanceRuntime) => SummaryParts) | undefined;
  handler(args: ToolArgs, ctx: ToolContext): Promise<ToolData | GateStop>;
}

function definitionError(name: string, problem: string): Error {
  return new Error(`defineTool(${name}): ${problem}`);
}

/** Names the first bad argument, the way SPEC §7.7 asks (`VALIDATION_ERROR` names the argument). */
export function validationErrorFrom(error: z.ZodError): SnError {
  const issue = error.issues[0];
  const path =
    issue === undefined || issue.path.length === 0 ? '' : issue.path.map(String).join('.');
  const argument = path === '' ? 'arguments' : path;
  const message = issue === undefined ? 'invalid arguments' : issue.message;
  return new SnError('VALIDATION_ERROR', `${argument}: ${message}`, { data: { argument } });
}

export function defineTool<S extends z.ZodObject>(spec: ToolSpec<S>): ToolDefinition {
  const { name } = spec;
  if (!TOOL_NAME.test(name)) throw definitionError(name, 'name must match ^[a-z][a-z0-9_]{0,63}$');

  const readOnly = spec.tier === 'read';
  const alwaysConfirm = spec.alwaysConfirm === true;
  const destructive = spec.destructive === true || alwaysConfirm;
  if (readOnly && (alwaysConfirm || spec.destructive === true)) {
    throw definitionError(name, 'a read tool cannot need confirmation or be destructive');
  }
  if (spec.requiredRoles !== undefined && spec.requiredRoles.length === 0) {
    throw definitionError(name, 'requiredRoles must not be empty when set');
  }
  if (spec.requiredRoles !== undefined && (spec.group === 'meta' || spec.tier === 'by_table')) {
    throw definitionError(
      name,
      'meta and generic table tools never declare requiredRoles (SPEC §6.2)',
    );
  }
  if (!readOnly && spec.tier !== 'by_table' && spec.summary === undefined) {
    throw definitionError(name, 'a static-tier write tool needs a confirmation summary');
  }

  for (const [key, field] of Object.entries(spec.inputSchema.shape)) {
    const described = (field as z.ZodType).description;
    if (described === undefined || described.trim() === '') {
      throw definitionError(name, `input "${key}" has no .describe() text`);
    }
  }
  if (!('instance' in spec.inputSchema.shape)) {
    throw definitionError(name, 'every tool takes the shared instance input (SPEC §8)');
  }

  // Every non-read call can need confirmation (on production), so it can carry the token.
  const inputSchema = readOnly
    ? spec.inputSchema
    : spec.inputSchema.extend({
        [CONFIRM_TOKEN_ARG]: z
          .string()
          .max(256)
          .optional()
          .describe(
            'Only when repeating a call that returned status confirmation_required, after the user saw its summary and agreed.',
          ),
      });

  const description = destructive
    ? `${spec.description.trim()} ${CONFIRMATION_DESCRIPTION_NOTE}`
    : spec.description.trim();
  if (description.length > MAX_DESCRIPTION_CHARS) {
    throw definitionError(
      name,
      `description is ${description.length} chars (max ${MAX_DESCRIPTION_CHARS})`,
    );
  }

  const annotations: ToolAnnotations = {
    title: spec.title,
    readOnlyHint: readOnly,
    destructiveHint: destructive,
    idempotentHint: readOnly,
    openWorldHint: false,
  };

  // The parsed value has the shape of z.output<S>; the cast erases it for the shared registry.
  type Args = z.output<S>;
  const typedHandler = spec.handler;
  const typedSummary = spec.summary;

  return {
    name,
    title: spec.title,
    description,
    group: spec.group,
    tier: spec.tier,
    ...(spec.requiredRoles === undefined ? {} : { requiredRoles: [...spec.requiredRoles] }),
    annotations,
    inputSchema,
    alwaysConfirm,
    parse(raw) {
      const result = inputSchema.safeParse(raw ?? {});
      if (!result.success) throw validationErrorFrom(result.error);
      return result.data as ToolArgs;
    },
    summary:
      typedSummary === undefined
        ? undefined
        : (args, instance) => typedSummary(args as Args, instance),
    handler: (args, ctx) => typedHandler(args as Args, ctx),
  };
}
