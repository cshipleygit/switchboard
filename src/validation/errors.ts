/**
 * Validation failures (SPEC §7.7 `VALIDATION_ERROR`, §6.4 `FIELD_FORBIDDEN`).
 * Messages name the argument. They quote input only where SPEC asks for it
 * (the offending encoded-query segment), and then truncated.
 */

export type ValidationErrorCode = 'VALIDATION_ERROR' | 'FIELD_FORBIDDEN';

export class ValidationError extends Error {
  readonly code: ValidationErrorCode;
  /** The tool argument at fault, e.g. `query` or `fields.short_description`. */
  readonly argument: string;

  constructor(argument: string, message: string, code: ValidationErrorCode = 'VALIDATION_ERROR') {
    super(`${argument}: ${message}`);
    this.name = 'ValidationError';
    this.code = code;
    this.argument = argument;
  }
}

const QUOTE_MAX = 80;

/** Quotes a snippet of input for an error message, truncated to a safe length. */
export function quote(snippet: string): string {
  const s = snippet.length > QUOTE_MAX ? `${snippet.slice(0, QUOTE_MAX)}…` : snippet;
  return JSON.stringify(s);
}
