/**
 * Structured logging (SPEC §12.4): JSON lines to stderr, optionally also to a file (mode 0600).
 *
 * stdout is reserved for the MCP protocol, so nothing here ever writes to it.
 * Every line passes through the redactor. Audit lines carry a fixed set of fields and no
 * field values, queries or bodies.
 */
import { closeSync, fchmodSync, openSync, writeSync } from 'node:fs';
import { redact, redactString } from './redact.js';

export const LOG_LEVELS = ['error', 'warn', 'info', 'debug'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

const SEVERITY: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

/** Anything with a `write(string)` method, e.g. `process.stderr`. */
export interface LogSink {
  write(chunk: string): unknown;
}

export interface LoggerOptions {
  readonly level?: LogLevel;
  /** Optional log file, opened for append with mode 0600. */
  readonly file?: string | null;
  /** Defaults to `process.stderr`. */
  readonly stream?: LogSink;
  /** Defaults to the current time. */
  readonly now?: () => Date;
}

/** One audit line per tool call. Only these fields are ever written. */
export interface AuditEntry {
  readonly tool: string;
  readonly instance: string;
  readonly environment: string;
  readonly tier: string;
  readonly table?: string;
  readonly sysId?: string;
  /** `ok` or an error code such as `SN_FORBIDDEN`. */
  readonly outcome: string;
  readonly durationMs: number;
}

const AUDIT_KEYS = [
  'tool',
  'instance',
  'environment',
  'tier',
  'table',
  'sysId',
  'outcome',
  'durationMs',
] as const satisfies readonly (keyof AuditEntry)[];

/** Keys the logger owns; caller fields with these names are prefixed with `field.`. */
const RESERVED = new Set(['ts', 'level', 'msg']);

export type LogFields = Readonly<Record<string, unknown>>;

export interface Logger {
  readonly level: LogLevel;
  isEnabled(level: LogLevel): boolean;
  error(msg: string, fields?: LogFields): void;
  warn(msg: string, fields?: LogFields): void;
  info(msg: string, fields?: LogFields): void;
  debug(msg: string, fields?: LogFields): void;
  /** Writes an info-level audit line with only the `AuditEntry` fields. */
  audit(entry: AuditEntry): void;
  /** A logger that adds `fields` to every line. Shares the sinks of its parent. */
  child(fields: LogFields): Logger;
  /** Closes the log file, if any. */
  close(): void;
}

interface Sinks {
  readonly stream: LogSink;
  fd: number | null;
  readonly now: () => Date;
}

export function createLogger(options: LoggerOptions = {}): Logger {
  const sinks: Sinks = {
    stream: options.stream ?? process.stderr,
    fd: null,
    now: options.now ?? (() => new Date()),
  };
  if (options.file !== undefined && options.file !== null) {
    sinks.fd = openLogFile(options.file, sinks.stream);
  }
  return new JsonLogger(options.level ?? 'info', sinks, {});
}

function openLogFile(file: string, stream: LogSink): number | null {
  try {
    const fd = openSync(file, 'a', 0o600);
    // The mode argument only applies when the file is created; tighten an existing file too.
    if (process.platform !== 'win32') fchmodSync(fd, 0o600);
    return fd;
  } catch (err) {
    stream.write(errorLine('cannot open log file; logging to stderr only', err));
    return null;
  }
}

function errorLine(msg: string, err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  return `${JSON.stringify({ ts: new Date().toISOString(), level: 'error', msg, code: typeof code === 'string' ? code : undefined })}\n`;
}

class JsonLogger implements Logger {
  readonly level: LogLevel;
  readonly #sinks: Sinks;
  readonly #bound: LogFields;

  constructor(level: LogLevel, sinks: Sinks, bound: LogFields) {
    this.level = level;
    this.#sinks = sinks;
    this.#bound = bound;
  }

  isEnabled(level: LogLevel): boolean {
    return SEVERITY[level] <= SEVERITY[this.level];
  }

  error(msg: string, fields?: LogFields): void {
    this.#log('error', msg, fields);
  }
  warn(msg: string, fields?: LogFields): void {
    this.#log('warn', msg, fields);
  }
  info(msg: string, fields?: LogFields): void {
    this.#log('info', msg, fields);
  }
  debug(msg: string, fields?: LogFields): void {
    this.#log('debug', msg, fields);
  }

  audit(entry: AuditEntry): void {
    const fields: Record<string, unknown> = { audit: true };
    for (const key of AUDIT_KEYS) {
      if (entry[key] !== undefined) fields[key] = entry[key];
    }
    this.#log('info', 'tool call', fields);
  }

  child(fields: LogFields): Logger {
    return new JsonLogger(this.level, this.#sinks, { ...this.#bound, ...fields });
  }

  close(): void {
    if (this.#sinks.fd !== null) {
      closeSync(this.#sinks.fd);
      this.#sinks.fd = null;
    }
  }

  #log(level: LogLevel, msg: string, fields?: LogFields): void {
    if (!this.isEnabled(level)) return;
    const record: Record<string, unknown> = {
      ts: this.#sinks.now().toISOString(),
      level,
      msg: redactString(msg),
    };
    const extra = redact({ ...this.#bound, ...fields }) as Record<string, unknown>;
    for (const [key, value] of Object.entries(extra)) {
      record[RESERVED.has(key) ? `field.${key}` : key] = value;
    }
    const line = `${JSON.stringify(record)}\n`;
    this.#sinks.stream.write(line);
    if (this.#sinks.fd !== null) {
      try {
        writeSync(this.#sinks.fd, line);
      } catch (err) {
        // Report once, then keep logging to stderr only.
        this.#sinks.fd = null;
        this.#sinks.stream.write(errorLine('log file write failed; logging to stderr only', err));
      }
    }
  }
}
