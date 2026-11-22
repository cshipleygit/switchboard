/**
 * Errors raised while loading configuration or resolving secret references.
 *
 * Messages name JSON paths, file paths and variable names only. They never
 * contain configuration values, because a value might be a secret.
 */

export type ConfigErrorCode =
  | 'CONFIG_NOT_FOUND'
  | 'CONFIG_PARSE_ERROR'
  | 'CONFIG_INVALID'
  | 'CONFIG_INLINE_SECRET'
  | 'CONFIG_SECRET_UNRESOLVED';

export interface ConfigIssue {
  /** Dotted JSON path, e.g. `instances.dev.auth.password`. Empty string = root. */
  readonly path: string;
  readonly message: string;
}

export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly issues: readonly ConfigIssue[];

  constructor(code: ConfigErrorCode, message: string, issues: readonly ConfigIssue[] = []) {
    super(message);
    this.name = 'ConfigError';
    this.code = code;
    this.issues = issues;
  }
}

const SIMPLE_KEY = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;

/** Formats a zod-style path as `a.b[0]["odd key"]`. */
export function formatPath(path: readonly PropertyKey[]): string {
  let out = '';
  for (const part of path) {
    if (typeof part === 'number') {
      out += `[${part}]`;
    } else {
      const key = String(part);
      if (SIMPLE_KEY.test(key)) {
        out += out === '' ? key : `.${key}`;
      } else {
        out += `[${JSON.stringify(key)}]`;
      }
    }
  }
  return out;
}

/** Renders issues as one line each: `path: message` (or `(root): message`). */
export function formatIssues(issues: readonly ConfigIssue[]): string {
  return issues.map((i) => `${i.path === '' ? '(root)' : i.path}: ${i.message}`).join('\n');
}
