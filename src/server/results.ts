/**
 * Tool result envelopes (SPEC §7.4, §7.7, §6.5).
 *
 * - Success: `structuredContent` carries the shaped object; the text content is its compact JSON.
 * - Error: `isError: true` and `structuredContent: { error: { code, message, httpStatus?, snError?,
 *   hint? } }`, with a short text line for clients that only read text.
 * - Confirmation: a normal (non-error) result `{ status: "confirmation_required" | "declined", … }`.
 */
import { ConfigError } from '../config/errors.js';
import { redactString } from '../logging/redact.js';
import { SnError } from '../sn/errors.js';
import { ValidationError } from '../validation/errors.js';

export interface TextContent {
  readonly type: 'text';
  readonly text: string;
}

/** The subset of an MCP `CallToolResult` switchboard produces. */
export interface ToolCallResult {
  [key: string]: unknown;
  content: TextContent[];
  structuredContent: Record<string, unknown>;
  isError?: true;
}

/** Serialises a success result, enforcing `limits.maxResultBytes` (SPEC §7.4). */
export function successResult(
  data: Readonly<Record<string, unknown>>,
  maxBytes: number,
): ToolCallResult {
  const json = JSON.stringify(data);
  if (Buffer.byteLength(json, 'utf8') > maxBytes) {
    throw new SnError('RESULT_TOO_LARGE', `The result is larger than ${maxBytes} bytes.`, {
      hint: 'Ask for fewer records (limit) or fewer fields (fields).',
    });
  }
  return { content: [{ type: 'text', text: json }], structuredContent: { ...data } };
}

/** A confirmation step result: normal (not an error), with a plain instruction in the text. */
export function confirmationResult(data: Readonly<Record<string, unknown>>): ToolCallResult {
  const status = data['status'];
  const next =
    status === 'confirmation_required'
      ? 'Nothing was changed yet. Show the user the summary and stop. Their original request does not count as agreement, because they have not seen this summary. Only after they reply that they agree, repeat the identical call with confirmToken.'
      : 'The user declined. Nothing was changed.';
  return {
    content: [{ type: 'text', text: `${JSON.stringify(data)}\n${next}` }],
    structuredContent: { ...data },
  };
}

export function errorResult(error: SnError): ToolCallResult {
  const payload = error.toPayload();
  const lines = [`Error ${error.code}: ${error.message}`];
  if (error.hint !== undefined) lines.push(`Hint: ${error.hint}`);
  return {
    content: [{ type: 'text', text: lines.join('\n') }],
    structuredContent: { error: payload },
    isError: true,
  };
}

/**
 * Converts a known failure to an `SnError`. Returns `undefined` for anything else, which the
 * caller treats as an internal error.
 */
export function toSnError(err: unknown): SnError | undefined {
  if (err instanceof SnError) return err;
  if (err instanceof ValidationError) {
    return new SnError(err.code, err.message, { data: { argument: err.argument } });
  }
  if (err instanceof ConfigError) {
    // Only reachable when an instance's credentials can't be resolved on first use (e.g. a
    // missing env variable). The message names the reference, never a value.
    return new SnError('CREDENTIALS_UNRESOLVED', redactString(err.message), {
      hint: 'Fix the instance credentials in the config or environment, then restart the server.',
      data: { reason: err.code },
    });
  }
  return undefined;
}
