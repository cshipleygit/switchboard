import { describe, expect, it } from 'vitest';
import {
  ALLOWED_PATH_PREFIXES,
  apiUrl,
  assertOrigin,
  assertSnUrl,
  attachmentFileUrl,
  attachmentListUrl,
  attachmentUploadUrl,
  attachmentUrl,
  oauthAuthorizeUrl,
  oauthRevokeUrl,
  oauthTokenUrl,
  pathTemplate,
  statsUrl,
  tableRecordUrl,
  tableUrl,
} from '../../../src/sn/urls.js';

const O = 'https://example1.service-now.com';
const SYS_ID = '0123456789abcdef0123456789abcdef';

describe('pathTemplate (trace spans, SPEC §12.4)', () => {
  const t = (url: URL) => pathTemplate(url.pathname);

  it('replaces table names, classes and sys_ids', () => {
    expect(t(tableUrl(O, 'incident', { sysparm_query: 'short_description=secret' }))).toBe(
      '/api/now/table/{table}',
    );
    expect(t(tableRecordUrl(O, 'incident', SYS_ID))).toBe('/api/now/table/{table}/{sys_id}');
    expect(t(statsUrl(O, 'change'))).toBe('/api/now/stats/{table}');
    expect(t(apiUrl(O, 'now/cmdb/instance', ['cmdb_ci_server', SYS_ID, 'relation', SYS_ID]))).toBe(
      '/api/now/cmdb/instance/{class}/{sys_id}/relation/{sys_id}',
    );
    expect(t(attachmentFileUrl(O, SYS_ID))).toBe('/api/now/attachment/{sys_id}/file');
  });

  it('keeps fixed API words and hides anything else', () => {
    expect(t(apiUrl(O, 'sn_chg_rest', ['change', 'normal']))).toBe(
      '/api/sn_chg_rest/change/normal',
    );
    expect(t(apiUrl(O, 'sn_chg_rest', ['change', SYS_ID, 'task']))).toBe(
      '/api/sn_chg_rest/change/{sys_id}/task',
    );
    expect(t(apiUrl(O, 'sn_sc', ['servicecatalog', 'items', SYS_ID, 'order_now']))).toBe(
      '/api/sn_sc/servicecatalog/items/{sys_id}/order_now',
    );
    expect(t(apiUrl(O, 'sn_cicd', ['update_set', 'commit', 'my-remote-set']))).toBe(
      '/api/sn_cicd/update_set/commit/{value}',
    );
  });

  it('never includes the query, and keeps the OAuth endpoints as they are', () => {
    expect(t(oauthRevokeUrl(O, 'a-secret-token'))).toBe('/oauth_revoke_token.do');
    expect(t(oauthTokenUrl(O))).toBe('/oauth_token.do');
  });

  it('fails closed on an unknown path', () => {
    expect(pathTemplate('/api/x_custom/thing/1')).toBe('/{path}');
  });
});

describe('URL templates', () => {
  it('builds Table API URLs with encoded query strings', () => {
    const u = tableUrl(O, 'incident', {
      sysparm_query: 'short_descriptionLIKEprinter jam^active=true',
      sysparm_limit: 5,
      sysparm_exclude_reference_link: true,
      sysparm_offset: undefined,
    });
    expect(u.href).toBe(
      `${O}/api/now/table/incident?sysparm_query=short_descriptionLIKEprinter%20jam%5Eactive%3Dtrue&sysparm_limit=5&sysparm_exclude_reference_link=true`,
    );
    expect(tableRecordUrl(O, 'incident', SYS_ID).href).toBe(
      `${O}/api/now/table/incident/${SYS_ID}`,
    );
    expect(tableUrl(O, 'incident', {}).href).toBe(`${O}/api/now/table/incident`);
  });

  it('builds the other fixed templates', () => {
    expect(statsUrl(O, 'incident', { sysparm_count: true }).href).toBe(
      `${O}/api/now/stats/incident?sysparm_count=true`,
    );
    expect(attachmentListUrl(O).href).toBe(`${O}/api/now/attachment`);
    expect(attachmentUrl(O, SYS_ID).pathname).toBe(`/api/now/attachment/${SYS_ID}`);
    expect(attachmentFileUrl(O, SYS_ID).pathname).toBe(`/api/now/attachment/${SYS_ID}/file`);
    expect(attachmentUploadUrl(O, { table_name: 'incident', file_name: 'a b.txt' }).search).toBe(
      '?table_name=incident&file_name=a%20b.txt',
    );
    expect(oauthTokenUrl(O).href).toBe(`${O}/oauth_token.do`);
    expect(oauthAuthorizeUrl(O, { response_type: 'code', state: 's&t' }).search).toBe(
      '?response_type=code&state=s%26t',
    );
    expect(apiUrl(O, 'sn_chg_rest', ['change', 'normal']).pathname).toBe(
      '/api/sn_chg_rest/change/normal',
    );
  });

  it('encodes every path segment so input cannot change the path', () => {
    expect(apiUrl(O, 'now/table', ['inc/../sys_user']).pathname).toBe(
      '/api/now/table/inc%2F..%2Fsys_user',
    );
    expect(apiUrl(O, 'now/table', ['a?b#c']).pathname).toBe('/api/now/table/a%3Fb%23c');
    expect(apiUrl(O, 'now/table', ['%2e%2e']).pathname).toBe('/api/now/table/%252e%252e');
  });

  it.each(['', '.', '..'])('rejects the path segment %j', (seg) => {
    expect(() => apiUrl(O, 'now/table', [seg])).toThrow(/invalid URL path segment/);
  });

  it('rejects a bad origin', () => {
    expect(() => tableUrl('http://example1.service-now.com', 'incident')).toThrow(/https origin/);
    expect(() => tableUrl(`${O}/x`, 'incident')).toThrow(/https origin/);
    expect(assertOrigin(O)).toBe(O);
  });
});

describe('assertSnUrl', () => {
  it('accepts every allowed prefix', () => {
    for (const p of ALLOWED_PATH_PREFIXES)
      expect(assertSnUrl(new URL(`${O}${p}x`), O).origin).toBe(O);
  });

  it.each([
    ['another origin', 'https://example2.service-now.com/api/now/table/incident', /origin/],
    ['credentials', 'https://u:p@example1.service-now.com/api/now/table/incident', /credentials/],
    ['a fragment', `${O}/api/now/table/incident#x`, /fragment/],
    ['a UI path', `${O}/nav_to.do`, /allowed ServiceNow API path/],
    ['a scripted REST path', `${O}/api/x_acme/thing`, /allowed ServiceNow API path/],
    ['a near-miss prefix', `${O}/api/nowx/table`, /allowed ServiceNow API path/],
  ])('rejects %s', (_n, href, pattern) => {
    expect(() => assertSnUrl(new URL(href), O)).toThrow(pattern);
  });
});
