import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createItsmEnv,
  IDS,
  json,
  queryOf,
  standardChoices,
  writesOf,
  type ItsmEnv,
} from '../../../helpers/itsm.js';

let env: ItsmEnv;
beforeEach(async () => {
  env = await createItsmEnv();
  env.on(standardChoices());
});
afterEach(async () => {
  await env.close();
});

const INC2 = '1'.repeat(32);
const NOT_FOUND = { status: 404, body: { error: {} } };

describe('problem_search', () => {
  it('searches open problems by text, label state and group', async () => {
    env.on(({ url }) => {
      if (url.pathname === '/api/now/table/sys_user_group') {
        return json({ result: [{ sys_id: IDS.group, name: 'Network' }] });
      }
      if (url.pathname === '/api/now/table/problem') return json({ result: [{ number: 'PRB1' }] });
      return undefined;
    });
    const r = await env.call('problem_search', {
      text: 'dns',
      state: 'root cause analysis',
      assignmentGroup: 'Network',
    });
    expect(r.data).toMatchObject({ table: 'problem', count: 1 });
    const q = env.requests.find((x) => x.url.pathname === '/api/now/table/problem');
    expect(queryOf(q!.url)).toBe(
      'short_descriptionLIKEdns^ORdescriptionLIKEdns^ORnumberLIKEdns' +
        `^active=true^state=104^assignment_group=${IDS.group}^ORDERBYDESCopened_at`,
    );
  });

  it('refuses an unknown state', async () => {
    expect((await env.error('problem_search', { state: 'Nope' }))['code']).toBe('CHOICE_UNKNOWN');
  });
});

describe('problem_get', () => {
  it('returns the record, its journal and the linked incidents', async () => {
    env.on(({ url }) => {
      if (url.pathname === '/api/now/table/problem' && queryOf(url) === 'number=PRB0000001') {
        return json({ result: [{ sys_id: IDS.problem }] });
      }
      if (url.pathname === `/api/now/table/problem/${IDS.problem}`) {
        return json({ result: { sys_id: IDS.problem, number: 'PRB0000001' } });
      }
      if (url.pathname === '/api/now/table/incident') {
        return json({ result: [{ number: 'INC1' }, { number: 'INC2' }] }, { 'x-total-count': '2' });
      }
      if (url.pathname === '/api/now/table/sys_journal_field') return json({ result: [] });
      return undefined;
    });
    const r = await env.call('problem_get', { id: 'PRB0000001' });
    expect(r.isError).toBe(false);
    expect(r.data['linkedIncidents']).toMatchObject({ count: 2, total: 2 });
    const linked = env.requests.find((x) => x.url.pathname === '/api/now/table/incident');
    expect(queryOf(linked!.url)).toBe(`parent=${IDS.problem}`);
    const journal = env.requests.find((x) => x.url.pathname.endsWith('sys_journal_field'));
    expect(queryOf(journal!.url)).toContain('name=problem^');
    expect(r.data['journal']).toMatchObject({ count: 0 });
  });

  it('answers NOT_FOUND for an unknown number', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/problem' ? json({ result: [] }) : undefined,
    );
    expect((await env.error('problem_get', { id: 'PRB0000009' }))['code']).toBe('NOT_FOUND');
  });
});

describe('problem_create', () => {
  it('posts the fields with the group resolved', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_group'
        ? json({ result: [{ sys_id: IDS.group, name: 'Network' }] })
        : undefined,
    );
    env.on(({ method }) =>
      method === 'POST'
        ? json({ result: { sys_id: IDS.problem, number: 'PRB0000002' } })
        : undefined,
    );
    const r = await env.call('problem_create', {
      shortDescription: '[switchboard-verify] p',
      assignmentGroup: 'Network',
      urgency: 1,
    });
    expect(r.data).toMatchObject({ created: true });
    expect(writesOf(env)[0]!.url.pathname).toBe('/api/now/table/problem');
    expect(writesOf(env)[0]!.body).toEqual({
      assignment_group: IDS.group,
      short_description: '[switchboard-verify] p',
      urgency: '1',
    });
  });

  it('refuses an ambiguous group', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user_group'
        ? json({
            result: [
              { sys_id: IDS.group, name: 'N' },
              { sys_id: IDS.user, name: 'N' },
            ],
          })
        : undefined,
    );
    const e = await env.error('problem_create', { shortDescription: 'x', assignmentGroup: 'N' });
    expect(e['code']).toBe('REFERENCE_AMBIGUOUS');
  });
});

describe('problem_update', () => {
  it('sets the state label and a work note', async () => {
    env.on(({ method }) =>
      method === 'PATCH' ? json({ result: { sys_id: IDS.problem } }) : undefined,
    );
    await env.call('problem_update', {
      id: IDS.problem,
      state: 'Root Cause Analysis',
      workNote: 'looking',
    });
    expect(writesOf(env)[0]!.body).toEqual({ state: '104', work_notes: 'looking' });
  });

  it('refuses an empty update and an unknown state', async () => {
    expect((await env.error('problem_update', { id: IDS.problem }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect((await env.error('problem_update', { id: IDS.problem, state: 'Zz' }))['code']).toBe(
      'CHOICE_UNKNOWN',
    );
  });
});

describe('problem_link_incident', () => {
  it('links each incident and reports failures without stopping', async () => {
    env.on(({ url }) => {
      if (url.pathname === `/api/now/table/problem/${IDS.problem}`) {
        return json({ result: { number: 'PRB0000001' } });
      }
      if (url.pathname === '/api/now/table/incident' && queryOf(url) === 'number=INC0000007') {
        return json({ result: [{ sys_id: INC2 }] });
      }
      return undefined;
    });
    env.on(({ method, url }) => {
      if (method !== 'PATCH') return undefined;
      if (url.pathname.endsWith(IDS.incident)) return NOT_FOUND;
      return json({ result: { sys_id: INC2, number: 'INC0000007' } });
    });
    const r = await env.call('problem_link_incident', {
      problemId: IDS.problem,
      incidentIds: ['INC0000007', IDS.incident, 'bad id'],
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ linked: 1, failed: 2, problem: { number: 'PRB0000001' } });
    const results = r.data['results'] as Array<Record<string, unknown>>;
    expect(results.map((x) => x['linked'])).toEqual([true, false, false]);
    expect((results[1]!['error'] as Record<string, unknown>)['code']).toBe('NOT_FOUND');
    expect((results[2]!['error'] as Record<string, unknown>)['code']).toBe('VALIDATION_ERROR');
    expect(writesOf(env).map((w) => w.body)).toEqual([
      { parent: IDS.problem },
      { parent: IDS.problem },
    ]);
  });

  it('stops with NOT_FOUND before writing when the problem does not exist', async () => {
    env.on(({ url }) =>
      url.pathname === `/api/now/table/problem/${IDS.problem}` ? NOT_FOUND : undefined,
    );
    const e = await env.error('problem_link_incident', {
      problemId: IDS.problem,
      incidentIds: [IDS.incident],
    });
    expect(e['code']).toBe('NOT_FOUND');
    expect(writesOf(env)).toEqual([]);
  });

  it('rejects an empty list and more than 20 incidents', async () => {
    const many = Array.from({ length: 21 }, (_, i) => `INC${String(i + 1).padStart(7, '0')}`);
    for (const incidentIds of [[], many]) {
      const r = await env.call('problem_link_incident', { problemId: IDS.problem, incidentIds });
      expect(r.isError).toBe(true);
      expect(r.text).toContain('incidentIds');
    }
    expect(writesOf(env)).toEqual([]);
  });
});
