/**
 * ServiceNow error mapping (SPEC §7.7). Every failure a tool can return is an `SnError`
 * with a stable code. Messages and ServiceNow error details are redacted.
 */
import { redactString } from '../logging/redact.js';

export type ErrorCode =
  | 'VALIDATION_ERROR'
  | 'FIELD_FORBIDDEN'
  | 'INSTANCE_UNKNOWN'
  | 'TIER_DISABLED'
  | 'PRODUCTION_BLOCKED'
  | 'CONFIRMATION_REQUIRED'
  | 'CONFIRMATION_INVALID'
  | 'SN_BAD_REQUEST'
  | 'SN_API_UNAVAILABLE'
  | 'AUTH_FAILED'
  | 'AUTH_REQUIRED'
  | 'SN_FORBIDDEN'
  | 'NOT_FOUND'
  | 'SN_CONFLICT'
  | 'SN_RATE_LIMITED'
  | 'SN_SERVER_ERROR'
  | 'SN_UNAVAILABLE'
  | 'SN_UNEXPECTED_REDIRECT'
  | 'TIMEOUT_UNKNOWN_OUTCOME'
  | 'RESULT_TOO_LARGE'
  | 'REFERENCE_NOT_FOUND'
  | 'REFERENCE_AMBIGUOUS'
  | 'CHOICE_UNKNOWN'
  | 'CREDENTIALS_UNRESOLVED'
  | 'INTERNAL_ERROR'
  // Generic writes (M11): SPEC §8.2 `attachment_upload`, §8.13 update-set discipline.
  | 'PATH_FORBIDDEN'
  | 'DEFAULT_UPDATE_SET'
  // Update-set discipline (M16): SPEC §8.13 item 3.
  | 'UPDATE_SET_MISMATCH'
  // Reporting (M18): SPEC �8.12 `report_run`.
  | 'REPORT_UNSUPPORTED'
  | 'REPORT_FILTER_UNSUPPORTED'
  // ATF authoring (M20): SPEC §11.2, §7.7.
  | 'ATF_STEP_INCOMPLETE'
  | 'ATF_INPUTS_FORBIDDEN'
  // ATF client test runner (SPEC 1.19): §11.4, §7.7.
  | 'ATF_RUNNER_MISSING';

/** ServiceNow's own error object (`{ "error": { "message", "detail" } }`), redacted. */
export interface SnErrorDetail {
  readonly message?: string;
  readonly detail?: string;
}

export interface SnErrorOptions {
  readonly httpStatus?: number;
  readonly snError?: SnErrorDetail;
  readonly hint?: string;
  /** Extra structured data for the tool result (e.g. reference candidates). Must hold no secrets. */
  readonly data?: Readonly<Record<string, unknown>>;
  readonly cause?: unknown;
}

export class SnError extends Error {
  readonly code: ErrorCode;
  readonly httpStatus: number | undefined;
  readonly snError: SnErrorDetail | undefined;
  readonly hint: string | undefined;
  readonly data: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, message: string, options: SnErrorOptions = {}) {
    super(
      redactString(message),
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = 'SnError';
    this.code = code;
    this.httpStatus = options.httpStatus;
    this.snError = options.snError;
    this.hint = options.hint === undefined ? undefined : redactString(options.hint);
    this.data = options.data;
  }

  /** The `structuredContent.error` payload of a failed tool result (SPEC §7.7). */
  toPayload(): Record<string, unknown> {
    const out: Record<string, unknown> = { code: this.code, message: this.message };
    if (this.httpStatus !== undefined) out['httpStatus'] = this.httpStatus;
    if (this.snError !== undefined) out['snError'] = this.snError;
    if (this.hint !== undefined) out['hint'] = this.hint;
    if (this.data !== undefined) Object.assign(out, this.data);
    return out;
  }
}

const MAX_DETAIL_CHARS = 1000;

function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return undefined;
  const s = redactString(value);
  return s.length > MAX_DETAIL_CHARS ? `${s.slice(0, MAX_DETAIL_CHARS)}…` : s;
}

/** Extracts and redacts ServiceNow's `error.message` / `error.detail` from a parsed body. */
export function extractSnError(body: unknown): SnErrorDetail | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const err = (body as { error?: unknown }).error;
  if (err === null || typeof err !== 'object') return undefined;
  const message = cleanText((err as { message?: unknown }).message);
  const detail = cleanText((err as { detail?: unknown }).detail);
  if (message === undefined && detail === undefined) return undefined;
  return {
    ...(message === undefined ? {} : { message }),
    ...(detail === undefined ? {} : { detail }),
  };
}

/** What kind of endpoint a request hit; decides how a 404 is read. */
export type EndpointKind = 'record' | 'collection' | 'plugin';

export interface HttpErrorContext {
  readonly status: number;
  readonly body: unknown;
  readonly kind: EndpointKind;
  /** `oauth_user` mode reports 401 as AUTH_REQUIRED (run `switchboard login`). */
  readonly perUser: boolean;
  readonly alias: string;
}

const URI_NOT_RESOURCE = /requested uri does not represent any resource/i;

/** Maps a non-2xx, non-3xx HTTP status to an `SnError`. */
export function mapHttpError(ctx: HttpErrorContext): SnError {
  const snError = extractSnError(ctx.body);
  const base = { httpStatus: ctx.status, ...(snError === undefined ? {} : { snError }) };
  const s = ctx.status;
  const snMessage = snError?.message ?? '';

  if ((s === 400 && URI_NOT_RESOURCE.test(snMessage)) || (s === 404 && ctx.kind === 'plugin')) {
    return new SnError(
      'SN_API_UNAVAILABLE',
      'This ServiceNow API is not available on the instance',
      {
        ...base,
        hint: 'The plugin that provides it is probably inactive.',
      },
    );
  }
  if (s === 400) return new SnError('SN_BAD_REQUEST', 'ServiceNow rejected the request', base);
  if (s === 401) {
    return ctx.perUser
      ? new SnError('AUTH_REQUIRED', `Not signed in to instance ${ctx.alias}`, {
          ...base,
          hint: `Run: switchboard login ${ctx.alias}`,
        })
      : new SnError('AUTH_FAILED', `Authentication failed for instance ${ctx.alias}`, {
          ...base,
          hint: 'Check the configured credentials. switchboard does not retry failed logins (account lockout).',
        });
  }
  if (s === 403) {
    return new SnError('SN_FORBIDDEN', 'The ServiceNow user lacks the role or ACL for this', base);
  }
  if (s === 404) {
    return ctx.kind === 'record'
      ? new SnError('NOT_FOUND', 'Record not found', base)
      : new SnError('SN_BAD_REQUEST', 'ServiceNow returned 404 Not Found', base);
  }
  if (s === 409) return new SnError('SN_CONFLICT', 'ServiceNow reported a conflict', base);
  if (s === 429) {
    return new SnError('SN_RATE_LIMITED', 'ServiceNow rate limit reached', {
      ...base,
      hint: 'Wait a little and try again.',
    });
  }
  if (s >= 500) return new SnError('SN_SERVER_ERROR', `ServiceNow server error (HTTP ${s})`, base);
  return new SnError('SN_BAD_REQUEST', `Unexpected HTTP status ${s}`, base);
}

export const HIBERNATION_HINT =
  'The instance may be hibernating (developer instances sleep when idle). Wake it by signing in to it in a browser, then retry.';
