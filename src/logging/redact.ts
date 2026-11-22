/**
 * Redaction (SPEC §12.2).
 *
 * Three layers:
 *   1. Key-based: values under sensitive keys (case-insensitive, `-`/`_` ignored) are replaced.
 *   2. Pattern-based, inside strings: `Basic …`/`Bearer …` credentials, `key=value` pairs and
 *      `"key": "value"` fragments whose key is sensitive.
 *   3. Known values: any currently loaded secret is scrubbed wherever it appears.
 */

export const REDACTED = '[REDACTED]';

/**
 * A key is sensitive when its normalised form ends with one of these. This covers the SPEC list
 * (authorization, cookie, set-cookie, password, passwd, secret, client_secret, token, access_token,
 * refresh_token, code_verifier, api_key) and close variants such as `clientSecret` or `X-Api-Key`.
 */
const SENSITIVE_SUFFIXES = [
  'authorization',
  'cookie',
  'password',
  'password2',
  'passwd',
  'secret',
  'token',
  'codeverifier',
  'apikey',
] as const;

/** Secrets shorter than this are scrubbed only where a whole string equals them. */
export const MIN_SUBSTRING_SECRET_LENGTH = 6;

const MAX_DEPTH = 32;

export function isSensitiveKey(key: string): boolean {
  const k = key.toLowerCase().replace(/[-_\s]/g, '');
  return SENSITIVE_SUFFIXES.some((suffix) => k.endsWith(suffix));
}

// ---------------------------------------------------------------------------
// Known secret values

const knownSecrets = new Set<string>();
/** Longest first, so a secret that contains another is scrubbed whole. */
let substringSecrets: string[] = [];

/** Registers a secret value (and its URL-encoded form) for scrubbing. Empty strings are ignored. */
export function registerSecret(value: string): void {
  if (value === '') return;
  knownSecrets.add(value);
  knownSecrets.add(encodeURIComponent(value));
  rebuildSubstringSecrets();
}

/**
 * Forgets one secret (and its URL-encoded form). Only for short-lived values owned by a single
 * caller, such as an OAuth access token that has just been replaced; otherwise the set would
 * grow with every refresh.
 */
export function unregisterSecret(value: string): void {
  if (value === '') return;
  knownSecrets.delete(value);
  knownSecrets.delete(encodeURIComponent(value));
  rebuildSubstringSecrets();
}

function rebuildSubstringSecrets(): void {
  substringSecrets = [...knownSecrets]
    .filter((s) => s.length >= MIN_SUBSTRING_SECRET_LENGTH)
    .sort((a, b) => b.length - a.length);
}

/** Forgets all registered secrets (tests, and instance teardown). */
export function clearKnownSecrets(): void {
  knownSecrets.clear();
  substringSecrets = [];
}

// ---------------------------------------------------------------------------
// Strings

const AUTH_SCHEME = /\b(Basic|Bearer)\s+[A-Za-z0-9._~+/=-]+/gi;
const KEY_VALUE = /([A-Za-z0-9_.-]+)=([^&\s#;,"']*)/g;
const JSON_PAIR = /"([^"\\]+)"(\s*:\s*)"(?:[^"\\]|\\.)*"/g;

export function redactString(input: string): string {
  if (knownSecrets.has(input)) return REDACTED;
  let out = input;
  for (const secret of substringSecrets) {
    if (out.includes(secret)) out = out.split(secret).join(REDACTED);
  }
  out = out.replace(AUTH_SCHEME, (_m, scheme: string) => `${scheme} ${REDACTED}`);
  out = out.replace(KEY_VALUE, (m, key: string) =>
    isSensitiveKey(key) ? `${key}=${REDACTED}` : m,
  );
  out = out.replace(JSON_PAIR, (m, key: string, sep: string) =>
    isSensitiveKey(key) ? `"${key}"${sep}"${REDACTED}"` : m,
  );
  return out;
}

// ---------------------------------------------------------------------------
// Structured values

/**
 * Returns a JSON-safe, redacted copy of `value`. Errors keep `name`, `message`, own fields
 * and `cause` but drop `stack`. Binary data is summarised. Cycles become `[Circular]`.
 */
export function redact(value: unknown): unknown {
  return walk(value, new Set<object>(), 0);
}

function walk(value: unknown, ancestors: Set<object>, depth: number): unknown {
  if (typeof value === 'string') return redactString(value);
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value === null || typeof value !== 'object') return value;
  if (ancestors.has(value)) return '[Circular]';
  if (depth >= MAX_DEPTH) return '[Truncated]';

  ancestors.add(value);
  try {
    return walkObject(value, ancestors, depth + 1);
  } finally {
    ancestors.delete(value);
  }
}

function walkObject(value: object, ancestors: Set<object>, depth: number): unknown {
  if (Array.isArray(value)) return value.map((v) => walk(v, ancestors, depth));
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (value instanceof URL) return redactString(value.href);
  if (ArrayBuffer.isView(value)) return `[Binary ${value.byteLength} bytes]`;
  if (value instanceof Map || value instanceof Headers) {
    return walkEntries(value.entries(), ancestors, depth);
  }
  if (value instanceof Set) return [...value].map((v) => walk(v, ancestors, depth));

  const out: Record<string, unknown> = {};
  if (value instanceof Error) {
    out['name'] = value.name;
    out['message'] = redactString(value.message);
    if (value.cause !== undefined) out['cause'] = walk(value.cause, ancestors, depth);
  }
  for (const [key, v] of Object.entries(value)) {
    if (key === 'stack') continue;
    out[key] = isSensitiveKey(key) ? REDACTED : walk(v, ancestors, depth);
  }
  return out;
}

function walkEntries(
  entries: Iterable<[unknown, unknown]>,
  ancestors: Set<object>,
  depth: number,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of entries) {
    const key = String(k);
    out[key] = isSensitiveKey(key) ? REDACTED : walk(v, ancestors, depth);
  }
  return out;
}

/**
 * Replaces the named fields of a record (e.g. dictionary fields of type password/password2).
 * Returns a shallow copy; fields that are absent stay absent.
 */
export function redactFields<T extends Record<string, unknown>>(
  record: T,
  fieldNames: Iterable<string>,
): T {
  const out: Record<string, unknown> = { ...record };
  for (const name of fieldNames) {
    if (Object.hasOwn(out, name)) out[name] = REDACTED;
  }
  return out as T;
}
