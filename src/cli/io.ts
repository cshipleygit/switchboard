/** Terminal output for CLI commands (never used by `serve`, whose stdout is the MCP channel). */
export interface CliIo {
  /** Results (stdout). Text is written as is; callers add newlines. */
  out(text: string): void;
  /** Progress, warnings and errors (stderr). */
  err(text: string): void;
}

export const processIo: CliIo = {
  out: (text) => {
    process.stdout.write(text);
  },
  err: (text) => {
    process.stderr.write(text);
  },
};

/**
 * Strips control, format (incl. bidi overrides and zero-width) and line/paragraph separator
 * characters from instance-supplied text before it reaches the terminal.
 */
export function printable(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '');
}
