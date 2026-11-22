import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createGenericEnv, json, queryOf, type GenericEnv } from '../../../helpers/generic.js';
import { reportFilterQuery } from '../../../../src/tools/reporting/read.js';

const REPORT = 'c'.repeat(32);
const INDICATOR = 'd'.repeat(32);
const OTHER = 'e'.repeat(32);

let env: GenericEnv;
beforeEach(async () => {
  env = await createGenericEnv({
    tables: { sys_db_object: '', sys_dictionary: '', sys_report: '', incident: 'task', task: '' },
    passwords: {},
    profiles: ['developer'],
  });
});
afterEach(async () => {
  await env.close();
});

function report(fields: Record<string, unknown>): void {
  env.on((url) =>
    url.pathname === `/api/now/table/sys_report/${REPORT}`
      ? json({
          result: {
            sys_id: REPORT,
            title: 'T',
            table: 'incident',
            type: 'bar',
            source_type: 'table',
            report_source: '',
            filter: '',
            field: '',
            aggregate: 'COUNT',
            sumfield: '',
            ...fields,
          },
        })
      : undefined,
  );
}

const statsUrl = (): URL | undefined =>
  env.requests.find((u) => u.pathname === '/api/now/stats/incident');

describe('report_list', () => {
  it('filters on title and table', async () => {
    env.on((url) =>
      url.pathname === '/api/now/table/sys_report'
        ? json({ result: [{ sys_id: REPORT, title: 'Open incidents' }] })
        : undefined,
    );
    const r = await env.call('report_list', { text: 'open', table: 'incident' });
    expect(r.data['count']).toBe(1);
    const url = env.requests.find((u) => u.pathname === '/api/now/table/sys_report');
    expect(queryOf(url as URL)).toBe('titleLIKEopen^table=incident^ORDERBYtitle');
  });

  it('rejects a bad table name', async () => {
    expect((await env.call('report_list', { table: 'Bad Table' })).isError).toBe(true);
  });
});

describe('report_get', () => {
  it('returns the definition and says a bar report is runnable', async () => {
    report({ field: 'priority' });
    const r = await env.call('report_get', { id: REPORT });
    expect(r.data['runnable']).toBe(true);
    expect((r.data['record'] as Record<string, unknown>)['field']).toBe('priority');
  });

  it('says why a trend report is not runnable, and reports NOT_FOUND', async () => {
    report({ type: 'trend' });
    const r = await env.call('report_get', { id: REPORT });
    expect(r.data['runnable']).toBe(false);
    expect(String(r.data['unsupportedReason'])).toContain('trend');
    env.on((url) =>
      url.pathname === `/api/now/table/sys_report/${OTHER}`
        ? { status: 404, body: { error: { message: 'No Record found' } } }
        : undefined,
    );
    expect((await env.error('report_get', { id: OTHER }))['code']).toBe('NOT_FOUND');
  });
});

describe('report_run', () => {
  it('aggregates a bar report with its group-by and strips report-only filter parts', async () => {
    report({ field: 'priority', filter: 'active=true^EQ^GROUPBYpriority' });
    env.on((url) =>
      url.pathname === '/api/now/stats/incident'
        ? json({
            result: [
              { groupby_fields: [{ field: 'priority', value: '1' }], stats: { count: '4' } },
              { groupby_fields: [{ field: 'priority', value: '2' }], stats: { count: '9' } },
            ],
          })
        : undefined,
    );
    const r = await env.call('report_run', { id: REPORT });
    expect(r.isError).toBe(false);
    expect(r.data['filter']).toBe('active=true');
    expect(statsUrl()?.searchParams.get('sysparm_group_by')).toBe('priority');
    expect(statsUrl()?.searchParams.get('sysparm_query')).toBe('active=true');
    const groups = r.data['groups'] as Array<{ stats: { count: number } }>;
    expect(groups.map((g) => g.stats.count)).toEqual([9, 4]);
  });

  it('uses the sum field for a SUM report', async () => {
    report({ type: 'pie', field: 'priority', aggregate: 'SUM', sumfield: 'business_duration' });
    env.on((url) =>
      url.pathname === '/api/now/stats/incident' ? json({ result: [] }) : undefined,
    );
    await env.call('report_run', { id: REPORT });
    expect(statsUrl()?.searchParams.get('sysparm_sum_fields')).toBe('business_duration');
  });

  it('computes a single score without grouping', async () => {
    report({ type: 'single_score', filter: 'active=true' });
    env.on((url) =>
      url.pathname === '/api/now/stats/incident'
        ? json({ result: { stats: { count: '7' } } })
        : undefined,
    );
    const r = await env.call('report_run', { id: REPORT });
    expect(r.data['stats']).toEqual({ count: 7 });
  });

  it('lists rows for a list report', async () => {
    report({ type: 'list', field_list: 'number,short_description' });
    env.on((url) =>
      url.pathname === '/api/now/table/incident'
        ? json({ result: [{ number: 'INC1' }] }, { 'x-total-count': '1' })
        : undefined,
    );
    const r = await env.call('report_run', { id: REPORT });
    expect(r.data['count']).toBe(1);
    expect(r.data['total']).toBe(1);
  });

  it('refuses unsupported types, sources and aggregates with REPORT_UNSUPPORTED', async () => {
    for (const fields of [
      { type: 'trend' },
      { source_type: 'report_source' },
      { aggregate: 'COUNT(DISTINCT' },
      { aggregate: 'SUM', sumfield: '' },
    ]) {
      report(fields);
      expect((await env.error('report_run', { id: REPORT }))['code']).toBe('REPORT_UNSUPPORTED');
    }
  });

  it('refuses a filter with a script value with REPORT_FILTER_UNSUPPORTED', async () => {
    report({ filter: 'sys_created_on>javascript:gs.evil()' });
    expect((await env.error('report_run', { id: REPORT }))['code']).toBe(
      'REPORT_FILTER_UNSUPPORTED',
    );
    expect(statsUrl()).toBeUndefined();
  });

  it('accepts the documented gs date helpers in a filter', () => {
    expect(
      reportFilterQuery('active=true^sys_created_on>javascript:gs.beginningOfToday()^EQ'),
    ).toBe('active=true^sys_created_on>javascript:gs.beginningOfToday()');
    expect(reportFilterQuery('^GROUPBYlocation')).toBe('');
  });
});

describe('pa_scorecard_get', () => {
  it('passes the indicator, breakdown and period to the PA API', async () => {
    env.on((url) =>
      url.pathname === '/api/now/pa/scorecards'
        ? json({ result: [{ uuid: INDICATOR, value: 3 }] })
        : undefined,
    );
    const r = await env.call('pa_scorecard_get', {
      indicator: INDICATOR,
      breakdown: OTHER,
      period: { from: '2026-10-01', to: '2026-11-01' },
    });
    expect(r.isError).toBe(false);
    expect(r.data['count']).toBe(1);
    const url = env.requests.find((u) => u.pathname === '/api/now/pa/scorecards') as URL;
    expect(url.searchParams.get('sysparm_uuid')).toBe(INDICATOR);
    expect(url.searchParams.get('sysparm_breakdown')).toBe(OTHER);
    expect(url.searchParams.get('sysparm_from')).toBe('2026-10-01');
    expect(url.searchParams.get('sysparm_include_scores')).toBe('true');
  });

  it('says so when no scores exist', async () => {
    env.on((url) => (url.pathname === '/api/now/pa/scorecards' ? json({ result: [] }) : undefined));
    const r = await env.call('pa_scorecard_get', { indicator: INDICATOR });
    expect(r.data['count']).toBe(0);
    expect(String(r.data['note'])).toContain('no scores');
  });

  it('maps a missing PA API to SN_API_UNAVAILABLE and validates input', async () => {
    env.on((url) =>
      url.pathname === '/api/now/pa/scorecards'
        ? { status: 404, body: { error: { message: 'not found' } } }
        : undefined,
    );
    expect((await env.error('pa_scorecard_get', { indicator: INDICATOR }))['code']).toBe(
      'SN_API_UNAVAILABLE',
    );
    expect((await env.call('pa_scorecard_get', { indicator: 'x' })).isError).toBe(true);
    expect(
      (await env.error('pa_scorecard_get', { indicator: INDICATOR, period: { from: 'soon' } }))[
        'code'
      ],
    ).toBe('VALIDATION_ERROR');
  });
});
