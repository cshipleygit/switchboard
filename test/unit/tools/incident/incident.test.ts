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

/** Answers a lookup of INC0010001 by number and the reads for the incident IDS.incident. */
function incidentReads(): void {
  env.on(({ method, url }) => {
    if (method !== 'GET') return undefined;
    if (url.pathname === '/api/now/table/incident' && queryOf(url) === 'number=INC0010001') {
      return json({ result: [{ sys_id: IDS.incident }] });
    }
    if (url.pathname === `/api/now/table/incident/${IDS.incident}`) {
      return json({
        result: { sys_id: IDS.incident, number: 'INC0010001', short_description: 'x' },
      });
    }
    if (url.pathname === '/api/now/table/sys_journal_field') {
      return json(
        {
          result: [
            {
              element: 'work_notes',
              value: 'n1',
              sys_created_by: 'a',
              sys_created_on: '2026-01-01 00:00:00',
            },
          ],
        },
        { 'x-total-count': '1' },
      );
    }
    if (url.pathname === '/api/now/attachment') {
      return json({ result: [{ sys_id: 'f'.repeat(32), file_name: 'a.txt', size_bytes: '3' }] });
    }
    return undefined;
  });
}

describe('incident_search', () => {
  it('builds one query from labels, references and filters', async () => {
    env.on(({ url }) => {
      if (url.pathname === '/api/now/table/sys_user_group') {
        return json({ result: [{ sys_id: IDS.group, name: 'Service Desk' }] });
      }
      if (url.pathname === '/api/now/table/incident') {
        return json({ result: [{ number: 'INC0010001' }] });
      }
      return undefined;
    });
    const r = await env.call('incident_search', {
      text: 'vpn',
      state: 'in progress',
      priority: 2,
      assignedToMe: true,
      assignmentGroup: 'Service Desk',
      openedAfter: '2026-01-31',
      query: 'category=network',
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ table: 'incident', count: 1 });
    const search = env.requests.find((q) => q.url.pathname === '/api/now/table/incident');
    expect(queryOf(search!.url)).toBe(
      'short_descriptionLIKEvpn^ORdescriptionLIKEvpn^ORnumberLIKEvpn' +
        '^active=true^state=2^priority=2^assigned_to=javascript:gs.getUserID()' +
        `^assignment_group=${IDS.group}^opened_at>=2026-01-31 00:00:00^category=network` +
        '^ORDERBYDESCopened_at',
    );
  });

  it('refuses an unknown state label and lists the valid ones', async () => {
    const e = await env.error('incident_search', { state: 'Nope' });
    expect(e['code']).toBe('CHOICE_UNKNOWN');
    expect(String(e['hint'])).toContain('In Progress');
  });

  it('rejects a bad date and ^NQ in the extra query', async () => {
    expect((await env.error('incident_search', { openedAfter: 'yesterday' }))['code']).toBe(
      'VALIDATION_ERROR',
    );
    expect((await env.error('incident_search', { query: 'a=1^NQb=2' }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });

  it('searches closed incidents when active is false', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/incident' ? json({ result: [] }) : undefined,
    );
    await env.call('incident_search', { active: false, caller: IDS.user });
    const q = env.requests.find((r) => r.url.pathname === '/api/now/table/incident');
    expect(queryOf(q!.url)).toContain('active=false');
    expect(queryOf(q!.url)).toContain(`caller_id=${IDS.user}`);
  });
});

describe('incident_get', () => {
  it('reads by number with the journal and attachments', async () => {
    incidentReads();
    const r = await env.call('incident_get', { id: 'inc0010001' });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ sysId: IDS.incident, table: 'incident' });
    expect(r.data['journal']).toMatchObject({ count: 1, total: 1 });
    expect(r.data['attachments']).toMatchObject({ count: 1 });
    const journalCall = env.requests.find((q) => q.url.pathname.endsWith('sys_journal_field'));
    expect(queryOf(journalCall!.url)).toContain('name=incident^');
    expect(journalCall!.url.searchParams.get('sysparm_limit')).toBe('20');
  });

  it('skips the journal when asked', async () => {
    incidentReads();
    const r = await env.call('incident_get', { id: IDS.incident, includeJournal: false });
    expect(r.data['journal']).toBeUndefined();
    expect(env.requests.some((q) => q.url.pathname.endsWith('sys_journal_field'))).toBe(false);
  });

  it('answers NOT_FOUND for an unknown number and rejects a malformed id', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/incident' ? json({ result: [] }) : undefined,
    );
    expect((await env.error('incident_get', { id: 'INC9999999' }))['code']).toBe('NOT_FOUND');
    expect((await env.error('incident_get', { id: 'not an id' }))['code']).toBe('VALIDATION_ERROR');
  });
});

describe('incident_create', () => {
  it('posts resolved references, string impact and the extra fields', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user'
        ? json({ result: [{ sys_id: IDS.user, name: 'Abel Tuter' }] })
        : undefined,
    );
    env.on(({ method, url }) =>
      method === 'POST' && url.pathname === '/api/now/table/incident'
        ? json({ result: { sys_id: IDS.incident, number: 'INC0010002' } })
        : undefined,
    );
    const r = await env.call('incident_create', {
      shortDescription: '[switchboard-verify] test',
      caller: 'abel.tuter',
      impact: 2,
      urgency: 3,
      extraFields: { u_site: 'HQ' },
    });
    expect(r.isError).toBe(false);
    expect(r.data).toMatchObject({ created: true });
    expect(writesOf(env)[0]!.body).toEqual({
      u_site: 'HQ',
      caller_id: IDS.user,
      short_description: '[switchboard-verify] test',
      impact: '2',
      urgency: '3',
    });
  });

  it('refuses an unknown caller, system fields and password fields', async () => {
    env.on(({ url }) =>
      url.pathname === '/api/now/table/sys_user' ? json({ result: [] }) : undefined,
    );
    expect(
      (await env.error('incident_create', { shortDescription: 'x', caller: 'nobody' }))['code'],
    ).toBe('REFERENCE_NOT_FOUND');
    for (const field of ['sys_id', 'u_secret']) {
      const e = await env.error('incident_create', {
        shortDescription: 'x',
        extraFields: { [field]: 'a' },
      });
      expect(e['code']).toBe('FIELD_FORBIDDEN');
    }
    expect(writesOf(env)).toEqual([]);
  });
});

describe('incident_update', () => {
  it('patches the state label as a value', async () => {
    incidentReads();
    env.on(({ method }) =>
      method === 'PATCH' ? json({ result: { sys_id: IDS.incident } }) : undefined,
    );
    const r = await env.call('incident_update', { id: 'INC0010001', state: 'In Progress' });
    expect(r.data).toMatchObject({ updated: true });
    const w = writesOf(env)[0]!;
    expect(w.method).toBe('PATCH');
    expect(w.url.pathname).toBe(`/api/now/table/incident/${IDS.incident}`);
    expect(w.body).toEqual({ state: '2' });
  });

  it('refuses an unknown state and an empty update', async () => {
    expect((await env.error('incident_update', { id: IDS.incident, state: 'Zzz' }))['code']).toBe(
      'CHOICE_UNKNOWN',
    );
    expect((await env.error('incident_update', { id: IDS.incident }))['code']).toBe(
      'VALIDATION_ERROR',
    );
  });
});

describe('incident_add_note', () => {
  it('writes comments or work_notes', async () => {
    env.on(({ method }) =>
      method === 'PATCH' ? json({ result: { sys_id: IDS.incident } }) : undefined,
    );
    await env.call('incident_add_note', { id: IDS.incident, text: 'hello', kind: 'comment' });
    await env.call('incident_add_note', { id: IDS.incident, text: 'secret', kind: 'work_note' });
    expect(writesOf(env).map((w) => w.body)).toEqual([
      { comments: 'hello' },
      { work_notes: 'secret' },
    ]);
  });

  it('answers NOT_FOUND when the record is gone', async () => {
    env.on(({ method }) => (method === 'PATCH' ? { status: 404, body: { error: {} } } : undefined));
    const e = await env.error('incident_add_note', {
      id: IDS.incident,
      text: 'x',
      kind: 'comment',
    });
    expect(e['code']).toBe('NOT_FOUND');
  });
});

describe('incident_resolve', () => {
  it('sets state, close code and notes by label', async () => {
    env.on(({ method }) =>
      method === 'PATCH' ? json({ result: { sys_id: IDS.incident } }) : undefined,
    );
    const r = await env.call('incident_resolve', {
      id: IDS.incident,
      closeCode: 'solution provided',
      closeNotes: 'done',
    });
    expect(r.data).toMatchObject({ resolvedTo: 'resolved' });
    expect(writesOf(env)[0]!.body).toEqual({
      state: '6',
      close_code: 'Solution provided',
      close_notes: 'done',
    });
    await env.call('incident_resolve', {
      id: IDS.incident,
      closeCode: 'Duplicate',
      closeNotes: 'dup',
      to: 'closed',
    });
    expect(writesOf(env)[1]!.body).toMatchObject({ state: '7' });
  });

  it('refuses an unknown close code before writing', async () => {
    const e = await env.error('incident_resolve', {
      id: IDS.incident,
      closeCode: 'Magic',
      closeNotes: 'x',
    });
    expect(e['code']).toBe('CHOICE_UNKNOWN');
    expect(writesOf(env)).toEqual([]);
  });
});

describe('tiers', () => {
  it('hides the write tools when the write tier is off, keeps the read tools', async () => {
    const readOnly = await createItsmEnv({ tiers: [] });
    try {
      const names = (await readOnly.harness.client.listTools()).tools.map((t) => t.name);
      expect(names).toContain('incident_search');
      expect(names).toContain('problem_get');
      expect(names).not.toContain('incident_create');
      expect(names).not.toContain('problem_link_incident');
    } finally {
      await readOnly.close();
    }
  });
});

describe('production confirmation', () => {
  it('asks for confirmation with a summary and writes nothing', async () => {
    const prod = await createItsmEnv({ environment: 'production', tiers: ['write'] });
    prod.on(standardChoices());
    try {
      const calls: Array<[string, Record<string, unknown>]> = [
        [
          'incident_create',
          {
            shortDescription: 's',
            description: 'd',
            caller: IDS.user,
            category: 'inquiry',
            subcategory: 'x',
            impact: 1,
            urgency: 1,
            assignmentGroup: IDS.group,
            assignedTo: IDS.user,
            cmdbCi: IDS.user,
            extraFields: { u_site: 'HQ' },
          },
        ],
        ['incident_update', { id: IDS.incident, state: 'New' }],
        ['incident_add_note', { id: IDS.incident, text: 'x', kind: 'comment' }],
        ['incident_resolve', { id: IDS.incident, closeCode: 'Duplicate', closeNotes: 'x' }],
        ['problem_create', { shortDescription: 's' }],
        ['problem_update', { id: IDS.problem, workNote: 'x' }],
        ['problem_link_incident', { problemId: IDS.problem, incidentIds: [IDS.incident] }],
      ];
      for (const [name, args] of calls) {
        const r = await prod.call(name, args);
        expect(JSON.stringify(r.data), name).toContain('confirmation_required');
      }
      expect(writesOf(prod)).toEqual([]);
    } finally {
      await prod.close();
    }
  });

  it('answers an unexpected response shape from a write with SN_UNAVAILABLE', async () => {
    env.on(({ method }) => (method === 'POST' ? json({ result: 'nope' }) : undefined));
    expect((await env.error('incident_create', { shortDescription: 'x' }))['code']).toBe(
      'SN_UNAVAILABLE',
    );
  });
});
