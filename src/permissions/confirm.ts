/**
 * Confirmation for risky calls (SPEC §6.5).
 *
 * Needed for every delete, every non-read call on production, and `update_set_commit`,
 * `update_set_back_out`, `role_grant`, `role_revoke` and `property_set` anywhere.
 *
 * Two paths, both bound to the exact call (tool, instance, arguments) and single use:
 *
 * - **Elicitation** (client declared form elicitation): the tool answers with an MRTR
 *   `input_required` result carrying a one-field form (`confirm`, boolean) and an opaque
 *   `requestState`. The retried call proceeds only with an accepting response.
 * - **Token fallback**: the tool answers `{ status: "confirmation_required", summary,
 *   confirmToken, expiresAt }`; the client repeats the identical call with `confirmToken`.
 *   `confirmToken = base64url(exp || HMAC-SHA256(processKey, canonicalJSON({tool, instance,
 *   argsWithoutToken, exp})))`, valid for 5 minutes.
 *
 * `requestState` has the same layout but uses a key derived from `processKey`, so one can
 * never be replayed as a `confirmToken` (which would skip the human prompt).
 *
 * This module is independent of the MCP SDK; the server layer (M8) maps a decision onto
 * `inputRequired(...)` or a normal tool result.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Environment, Tier } from '../config/schema.js';
import { redactString } from '../logging/redact.js';
import { SnError } from '../sn/errors.js';
import { isProduction, productionLabel } from './production.js';

export const CONFIRM_TTL_MS = 5 * 60 * 1000;

/** Tools that always need confirmation, on any environment (besides every delete). */
export const ALWAYS_CONFIRM_TOOLS: readonly string[] = [
  'property_set',
  'role_grant',
  'role_revoke',
  'update_set_back_out',
  'update_set_commit',
];

/** The argument that carries the fallback token. */
export const CONFIRM_TOKEN_ARG = 'confirmToken';

/** The key of the single input request in an MRTR confirmation round. */
export const CONFIRM_INPUT_KEY = 'confirm';

/** Sentence for the description of every confirmable tool (SPEC §6.5 item 2). */
export const CONFIRMATION_DESCRIPTION_NOTE =
  'Needs confirmation: show the user the returned summary and repeat the call with confirmToken only after they agree.';

export interface ConfirmationPolicyInput {
  /** The tier this call needs (`read` for read tools). */
  readonly tier: Tier;
  readonly environment: Environment;
  /** The call deletes something, or the tool is in {@link ALWAYS_CONFIRM_TOOLS}. */
  readonly alwaysConfirm: boolean;
}

export function confirmationRequired(input: ConfirmationPolicyInput): boolean {
  return input.alwaysConfirm || (isProduction(input.environment) && input.tier !== 'read');
}

// ---------------------------------------------------------------------------
// Canonical JSON

/** JSON with object keys sorted at every level; `undefined` object members are dropped. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('canonicalJson: non-finite number');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
  }
  throw new TypeError(`canonicalJson: unsupported ${typeof value}`);
}

// ---------------------------------------------------------------------------
// Summary

export interface ConfirmationSummaryInput {
  readonly tool: string;
  readonly alias: string;
  readonly environment: Environment;
  /** What will happen, e.g. "Delete record". */
  readonly action: string;
  /** What is acted on, e.g. "incident INC0010001". */
  readonly target: string;
  /** One line per field change, e.g. "state → 6". */
  readonly changes?: readonly string[];
  readonly irreversible: boolean;
}

const MAX_CHANGE_LINES = 20;
const MAX_LINE_CHARS = 200;

function clip(line: string): string {
  const oneLine = line.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_LINE_CHARS ? `${oneLine.slice(0, MAX_LINE_CHARS)}…` : oneLine;
}

/** The text shown to the user before they confirm. Redacted. */
export function formatSummary(input: ConfirmationSummaryInput): string {
  const where = isProduction(input.environment)
    ? productionLabel(input.alias)
    : `instance ${input.alias} (${input.environment})`;
  const lines = [
    `Confirm ${input.tool} on ${where}.`,
    `Action: ${clip(input.action)}`,
    `Target: ${clip(input.target)}`,
  ];
  const changes = input.changes ?? [];
  if (changes.length > 0) {
    lines.push('Changes:');
    for (const c of changes.slice(0, MAX_CHANGE_LINES)) lines.push(`- ${clip(c)}`);
    if (changes.length > MAX_CHANGE_LINES) {
      lines.push(`- … and ${changes.length - MAX_CHANGE_LINES} more`);
    }
  }
  lines.push(input.irreversible ? 'This cannot be undone.' : 'This can be changed back later.');
  return redactString(lines.join('\n'));
}

// ---------------------------------------------------------------------------
// Tokens

export interface CallBinding {
  readonly tool: string;
  /** The resolved instance alias (not the raw `instance` argument). */
  readonly instance: string;
  /** The parsed tool arguments; `confirmToken` and `instance` are ignored. */
  readonly args: Readonly<Record<string, unknown>>;
}

type Purpose = 'token' | 'state';

const EXP_BYTES = 8;
const MAC_BYTES = 32;
const TOKEN_BYTES = EXP_BYTES + MAC_BYTES;
const BASE64URL = /^[A-Za-z0-9_-]+$/;

export type InvalidReason = 'malformed' | 'expired' | 'mismatch' | 'used';

const INVALID_MESSAGES: Record<InvalidReason, string> = {
  malformed: 'is not a valid confirmation',
  expired: 'has expired',
  mismatch: 'does not match this call (tool, instance and arguments must be identical)',
  used: 'has already been used',
};

function invalid(what: string, reason: InvalidReason): SnError {
  return new SnError('CONFIRMATION_INVALID', `The ${what} ${INVALID_MESSAGES[reason]}.`, {
    hint: `Call the tool again without ${CONFIRM_TOKEN_ARG} to get a new confirmation.`,
    data: { reason },
  });
}

function bindingArgs(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args)) {
    if (k !== CONFIRM_TOKEN_ARG && k !== 'instance') out[k] = v;
  }
  return out;
}

export interface ConfirmationServiceOptions {
  /** 32 random bytes per process by default. */
  readonly processKey?: Uint8Array;
  readonly ttlMs?: number;
  readonly now?: () => number;
}

export interface ConfirmationRequiredResult {
  readonly status: 'confirmation_required';
  readonly summary: string;
  readonly confirmToken: string;
  /** ISO 8601. */
  readonly expiresAt: string;
}

export interface ConfirmationDeclinedResult {
  readonly status: 'declined';
  readonly summary: string;
}

/** Wire params of a form-mode `elicitation/create` request (MCP 2026-07-28). */
export interface FormElicitation {
  readonly mode: 'form';
  readonly message: string;
  readonly requestedSchema: {
    readonly type: 'object';
    readonly properties: {
      readonly confirm: {
        readonly type: 'boolean';
        readonly title: string;
        readonly description: string;
        readonly default: false;
      };
    };
    readonly required: readonly ['confirm'];
  };
}

export interface ConfirmationCheck extends CallBinding {
  readonly summary: string;
  /** The client declared form elicitation support for this request. */
  readonly clientSupportsElicitation: boolean;
  /** On an MRTR retry: the echoed `requestState` and the response to the `confirm` input. */
  readonly retry?: { readonly requestState: string; readonly response: unknown };
}

export type ConfirmationDecision =
  | { readonly kind: 'proceed'; readonly via: 'token' | 'elicitation' }
  | {
      readonly kind: 'elicit';
      readonly inputKey: typeof CONFIRM_INPUT_KEY;
      readonly request: FormElicitation;
      readonly requestState: string;
    }
  | { readonly kind: 'token_required'; readonly result: ConfirmationRequiredResult }
  | { readonly kind: 'declined'; readonly result: ConfirmationDeclinedResult };

/** True only for `{ action: "accept", content: { confirm: true } }`. */
export function isAcceptingResponse(response: unknown): boolean {
  if (typeof response !== 'object' || response === null) return false;
  const r = response as { action?: unknown; content?: unknown };
  if (r.action !== 'accept' || typeof r.content !== 'object' || r.content === null) return false;
  return (r.content as { confirm?: unknown }).confirm === true;
}

export function formElicitation(summary: string): FormElicitation {
  return {
    mode: 'form',
    message: summary,
    requestedSchema: {
      type: 'object',
      properties: {
        confirm: {
          type: 'boolean',
          title: 'Confirm',
          description: 'Tick to carry out the action described above.',
          default: false,
        },
      },
      required: ['confirm'],
    },
  };
}

/** One per server process. Holds the HMAC key and the spent-token set. */
export class ConfirmationService {
  readonly #tokenKey: Buffer;
  readonly #stateKey: Buffer;
  readonly #ttlMs: number;
  readonly #now: () => number;
  /** MAC (hex) → expiry, for tokens and states already used. */
  readonly #spent = new Map<string, number>();
  #lastExp = 0;

  constructor(options: ConfirmationServiceOptions = {}) {
    const key = Buffer.from(options.processKey ?? randomBytes(32));
    if (key.length < 32) throw new Error('processKey must be at least 32 bytes');
    this.#tokenKey = key;
    this.#stateKey = createHmac('sha256', key).update('switchboard elicitation state').digest();
    this.#ttlMs = options.ttlMs ?? CONFIRM_TTL_MS;
    this.#now = options.now ?? Date.now;
  }

  /** Number of remembered spent tokens (for tests). */
  get spentCount(): number {
    return this.#spent.size;
  }

  /** Issues a `confirmToken` for this exact call. */
  issueToken(binding: CallBinding): { token: string; expiresAt: number } {
    return this.#issue(binding, 'token');
  }

  /** Checks and spends a `confirmToken`. Throws `CONFIRMATION_INVALID`. */
  redeemToken(token: string, binding: CallBinding): void {
    this.#redeem(token, binding, 'token');
  }

  /**
   * Decides what a confirmable call does next. Throws `CONFIRMATION_INVALID` for a bad token
   * or request state.
   */
  check(input: ConfirmationCheck): ConfirmationDecision {
    const token = input.args[CONFIRM_TOKEN_ARG];
    if (token !== undefined) {
      if (typeof token !== 'string') throw invalid('confirmToken', 'malformed');
      this.#redeem(token, input, 'token');
      return { kind: 'proceed', via: 'token' };
    }

    if (input.retry !== undefined) {
      this.#redeem(input.retry.requestState, input, 'state');
      if (isAcceptingResponse(input.retry.response)) return { kind: 'proceed', via: 'elicitation' };
      return { kind: 'declined', result: { status: 'declined', summary: input.summary } };
    }

    if (input.clientSupportsElicitation) {
      const { token: requestState } = this.#issue(input, 'state');
      return {
        kind: 'elicit',
        inputKey: CONFIRM_INPUT_KEY,
        request: formElicitation(input.summary),
        requestState,
      };
    }

    const issued = this.#issue(input, 'token');
    return {
      kind: 'token_required',
      result: {
        status: 'confirmation_required',
        summary: input.summary,
        confirmToken: issued.token,
        expiresAt: new Date(issued.expiresAt).toISOString(),
      },
    };
  }

  #mac(binding: CallBinding, exp: number, purpose: Purpose): Buffer {
    const payload = canonicalJson({
      tool: binding.tool,
      instance: binding.instance,
      args: bindingArgs(binding.args),
      exp,
    });
    const key = purpose === 'token' ? this.#tokenKey : this.#stateKey;
    return createHmac('sha256', key).update(payload, 'utf8').digest();
  }

  #issue(binding: CallBinding, purpose: Purpose): { token: string; expiresAt: number } {
    const now = this.#now();
    this.#prune(now);
    // Strictly increasing, so two tokens for the same call in the same millisecond differ
    // (the MAC is deterministic, and a spent one must not block a fresh one).
    const exp = Math.max(now + this.#ttlMs, this.#lastExp + 1);
    this.#lastExp = exp;
    const buf = Buffer.alloc(TOKEN_BYTES);
    buf.writeBigUInt64BE(BigInt(exp), 0);
    this.#mac(binding, exp, purpose).copy(buf, EXP_BYTES);
    return { token: buf.toString('base64url'), expiresAt: exp };
  }

  #redeem(token: string, binding: CallBinding, purpose: Purpose): void {
    const what = purpose === 'token' ? 'confirmToken' : 'confirmation request state';
    const now = this.#now();
    this.#prune(now);
    if (!BASE64URL.test(token)) throw invalid(what, 'malformed');
    const buf = Buffer.from(token, 'base64url');
    if (buf.length !== TOKEN_BYTES) throw invalid(what, 'malformed');
    const exp = Number(buf.readBigUInt64BE(0));
    const mac = buf.subarray(EXP_BYTES);
    if (!timingSafeEqual(mac, this.#mac(binding, exp, purpose))) throw invalid(what, 'mismatch');
    if (exp <= now) throw invalid(what, 'expired');
    const id = mac.toString('hex');
    if (this.#spent.has(id)) throw invalid(what, 'used');
    this.#spent.set(id, exp);
  }

  #prune(now: number): void {
    for (const [id, exp] of this.#spent) if (exp <= now) this.#spent.delete(id);
  }
}
