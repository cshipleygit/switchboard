/**
 * URL construction (SPEC §7.1). Every ServiceNow URL is built here from a fixed template.
 * Path segments are encoded, query strings are encoded, and the result is checked against
 * the instance origin and an allow-list of path prefixes. `SnClient` accepts only `SnUrl`.
 */

declare const snUrlBrand: unique symbol;
/** A URL produced by this module. The brand stops ad-hoc URLs reaching the client. */
export type SnUrl = URL & { readonly [snUrlBrand]: true };

export const ALLOWED_PATH_PREFIXES = [
  '/api/now/',
  '/api/sn_chg_rest/',
  '/api/sn_sc/',
  '/api/sn_km_api/',
  '/api/sn_cicd/',
  '/oauth_token.do',
  '/oauth_auth.do',
  '/oauth_revoke_token.do',
] as const;

/** API base paths that templates may start from. */
export type ApiBase =
  | 'now/table'
  | 'now/stats'
  | 'now/attachment'
  | 'now/cmdb/instance'
  | 'now/cmdb/meta'
  | 'now/identifyreconcile'
  | 'now/pa'
  | 'sn_chg_rest'
  | 'sn_sc'
  | 'sn_km_api'
  | 'sn_cicd';

export type QueryValue = string | number | boolean | undefined;
export type QueryParams = Readonly<Record<string, QueryValue>>;

/** A path segment may be anything except empty, `.` or `..` (those would change the path). */
function encodeSegment(segment: string): string {
  if (segment === '' || segment === '.' || segment === '..') {
    throw new Error(`invalid URL path segment ${JSON.stringify(segment)}`);
  }
  return encodeURIComponent(segment);
}

function encodeQuery(params: QueryParams | undefined): string {
  if (params === undefined) return '';
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined) continue;
    pairs.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return pairs.length === 0 ? '' : `?${pairs.join('&')}`;
}

/** Normalises and checks an instance origin (already validated by the config schema). */
export function assertOrigin(origin: string): string {
  const u = new URL(origin);
  if (u.protocol !== 'https:' || u.origin !== origin) {
    throw new Error('instance origin must be an https origin with no path');
  }
  return origin;
}

/** Final checks on a built URL: same origin, allow-listed prefix, no credentials or fragment. */
export function assertSnUrl(url: URL, origin: string): SnUrl {
  if (url.origin !== origin) throw new Error('URL origin does not match the instance');
  if (url.username !== '' || url.password !== '' || url.hash !== '') {
    throw new Error('URL must not carry credentials or a fragment');
  }
  if (!ALLOWED_PATH_PREFIXES.some((p) => url.pathname.startsWith(p))) {
    throw new Error('URL path is not an allowed ServiceNow API path');
  }
  return url as SnUrl;
}

function build(origin: string, path: string, params?: QueryParams): SnUrl {
  const o = assertOrigin(origin);
  return assertSnUrl(new URL(`${o}${path}${encodeQuery(params)}`), o);
}

/** `{origin}/api/{base}/{...segments}` with each segment encoded. */
export function apiUrl(
  origin: string,
  base: ApiBase,
  segments: readonly string[],
  params?: QueryParams,
): SnUrl {
  const path = `/api/${base}${segments.map((s) => `/${encodeSegment(s)}`).join('')}`;
  return build(origin, path, params);
}

// Templates. Callers validate identifiers (src/validation) before calling these.

/** Table API collection: `/api/now/table/{table}`. */
export function tableUrl(origin: string, table: string, params?: QueryParams): SnUrl {
  return apiUrl(origin, 'now/table', [table], params);
}

/** Table API record: `/api/now/table/{table}/{sys_id}`. */
export function tableRecordUrl(
  origin: string,
  table: string,
  sysId: string,
  params?: QueryParams,
): SnUrl {
  return apiUrl(origin, 'now/table', [table, sysId], params);
}

/** Aggregate API: `/api/now/stats/{table}`. */
export function statsUrl(origin: string, table: string, params?: QueryParams): SnUrl {
  return apiUrl(origin, 'now/stats', [table], params);
}

/** Attachment metadata list: `/api/now/attachment`. */
export function attachmentListUrl(origin: string, params?: QueryParams): SnUrl {
  return apiUrl(origin, 'now/attachment', [], params);
}

/** Attachment metadata: `/api/now/attachment/{sys_id}`. */
export function attachmentUrl(origin: string, sysId: string): SnUrl {
  return apiUrl(origin, 'now/attachment', [sysId]);
}

/** Attachment content: `/api/now/attachment/{sys_id}/file`. */
export function attachmentFileUrl(origin: string, sysId: string): SnUrl {
  return apiUrl(origin, 'now/attachment', [sysId, 'file']);
}

/** Attachment upload: `/api/now/attachment/file?table_name=…&table_sys_id=…&file_name=…`. */
export function attachmentUploadUrl(origin: string, params: QueryParams): SnUrl {
  return apiUrl(origin, 'now/attachment', ['file'], params);
}

// ---------------------------------------------------------------------------
// Path templates for trace spans (SPEC §12.4)

/** API bases, longest first, and the placeholder for the segment right after the base. */
const TEMPLATE_BASES: readonly { readonly prefix: string; readonly first?: string }[] = [
  { prefix: '/api/now/cmdb/instance', first: '{class}' },
  { prefix: '/api/now/cmdb/meta', first: '{class}' },
  { prefix: '/api/now/identifyreconcile' },
  { prefix: '/api/now/attachment' },
  { prefix: '/api/now/table', first: '{table}' },
  { prefix: '/api/now/stats', first: '{table}' },
  { prefix: '/api/now/pa' },
  { prefix: '/api/sn_chg_rest' },
  { prefix: '/api/sn_sc' },
  { prefix: '/api/sn_km_api' },
  { prefix: '/api/sn_cicd' },
];

/** Fixed words in the templates above. Any other segment is replaced. */
const LITERAL_SEGMENTS = new Set([
  'articles',
  'back_out',
  'catalogs',
  'change',
  'commit',
  'conflict',
  'create',
  'emergency',
  'file',
  'items',
  'knowledge',
  'nextstates',
  'normal',
  'order_now',
  'preview',
  'progress',
  'relation',
  'results',
  'retrieve',
  'run',
  'scorecards',
  'servicecatalog',
  'standard',
  'task',
  'template',
  'testsuite',
  'update_set',
]);

const SYS_ID_SEGMENT = /^[0-9a-f]{32}$/;

/**
 * The path of a ServiceNow URL with every identifier replaced, e.g.
 * `/api/now/table/{table}/{sys_id}`. Fails closed: a segment that isn't a known fixed word
 * becomes `{value}`, and an unknown path becomes `/{path}`. The query string is never included.
 */
export function pathTemplate(pathname: string): string {
  if (pathname === '/oauth_token.do' || pathname === '/oauth_revoke_token.do') return pathname;
  if (pathname === '/oauth_auth.do') return pathname;
  const base = TEMPLATE_BASES.find(
    (b) => pathname === b.prefix || pathname.startsWith(`${b.prefix}/`),
  );
  if (base === undefined) return '/{path}';
  const rest = pathname
    .slice(base.prefix.length)
    .split('/')
    .filter((s) => s !== '');
  const parts = rest.map((segment, i) => {
    if (i === 0 && base.first !== undefined) return base.first;
    if (SYS_ID_SEGMENT.test(segment)) return '{sys_id}';
    return LITERAL_SEGMENTS.has(segment) ? segment : '{value}';
  });
  return [base.prefix, ...parts].join('/');
}

/** OAuth token endpoint: `/oauth_token.do`. */
export function oauthTokenUrl(origin: string): SnUrl {
  return build(origin, '/oauth_token.do');
}

/** OAuth authorize endpoint: `/oauth_auth.do?…`. */
export function oauthAuthorizeUrl(origin: string, params: QueryParams): SnUrl {
  return build(origin, '/oauth_auth.do', params);
}

/**
 * OAuth token revocation (t_RevokeOAuthToken): `/oauth_revoke_token.do?token=…`. The documented
 * form puts the access or refresh token in the query string; no authentication is needed.
 */
export function oauthRevokeUrl(origin: string, token: string): SnUrl {
  return build(origin, '/oauth_revoke_token.do', { token });
}
