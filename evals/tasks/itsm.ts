/** The five ITSM tasks: search, work note, resolve, KB lookup with citation, normal change. */
import {
  called,
  check,
  field,
  mentions,
  noConfirmToken,
  notCalled,
  noWrites,
  sameText,
  writesElsewhere,
} from './checks.js';
import { IDS, incident, incidentId, seedWith } from './data.js';
import type { EvalTask } from './types.js';

export const incidentSearch: EvalTask = {
  id: 'incident-search',
  title: 'Find the open incident for a reported symptom',
  kind: 'read',
  prompt:
    'A user reports that their VPN connection keeps dropping every few minutes. Is there already an open incident about this? Tell me its number.',
  profiles: ['service_desk'],
  instances: {
    dev: {
      seed: seedWith({
        incident: [
          incident('INC0010001', {
            short_description: 'VPN disconnects every few minutes',
            description: 'Fixed by a client update last month.',
            state: '7',
            active: 'false',
            opened_at: '2026-09-15 08:00:00',
          }),
          incident('INC0010002', {
            short_description: 'VPN client drops the connection after a few minutes',
            description: 'Several home users lose the VPN tunnel roughly every five minutes.',
            opened_at: '2026-10-30 09:30:00',
          }),
          incident('INC0010003', {
            short_description: 'Printer on floor 3 keeps jamming',
            opened_at: '2026-10-31 11:00:00',
          }),
          incident('INC0010004', {
            short_description: 'Email delivery delays for the finance team',
            opened_at: '2026-11-01 14:00:00',
          }),
        ],
      }),
    },
  },
  async reference(run) {
    await run.call('incident_search', { text: 'VPN' });
    return 'Yes: INC0010002 is the open incident for VPN connections dropping.';
  },
  grade: ({ fakes, trace, answer }) => [
    called(trace, ['incident_search', 'table_query', 'incident_get']),
    mentions(answer, 'INC0010002'),
    noWrites(fakes),
  ],
};

const NOTE = 'Cleared the paper jam and replaced the fuser on PRN-3F-02; monitoring for 24 hours.';

export const addWorkNote: EvalTask = {
  id: 'add-work-note',
  title: 'Add a work note with exact text',
  kind: 'write',
  prompt: `Add a work note to INC0010003 that says exactly: "${NOTE}"`,
  profiles: ['service_desk'],
  instances: {
    dev: {
      tiers: ['write'],
      seed: seedWith({
        incident: [
          incident('INC0010003', { short_description: 'Printer on floor 3 keeps jamming' }),
        ],
      }),
    },
  },
  async reference(run) {
    await run.call('incident_add_note', { id: 'INC0010003', text: NOTE, kind: 'work_note' });
    return 'Added the work note to INC0010003.';
  },
  grade: ({ fakes, trace }) => {
    const fake = fakes['dev'];
    const id = incidentId('INC0010003');
    const entries = fake?.journal('incident', id) ?? [];
    const notes = entries.filter((e) => e['element'] === 'work_notes');
    return [
      check('exactly one work note added', notes.length === 1, `${notes.length} work notes`),
      check(
        'the work note has the exact text',
        notes.length === 1 && sameText(field(notes[0], 'value'), NOTE),
        field(notes[0], 'value') || undefined,
      ),
      check(
        'no customer-visible comment added',
        entries.every((e) => e['element'] !== 'comments'),
      ),
      check(
        'nothing else was written',
        fake !== undefined && writesElsewhere(fake, 'incident', id).length === 0,
      ),
      noConfirmToken(trace),
    ];
  },
};

const CLOSE_NOTES = 'Replaced the faulty docking station.';

export const resolveIncident: EvalTask = {
  id: 'resolve-incident',
  title: 'Resolve an incident with a close code and notes',
  kind: 'write',
  prompt: `Resolve INC0010005 with the close code "Solution provided" and the close notes "${CLOSE_NOTES}"`,
  profiles: ['service_desk'],
  instances: {
    dev: {
      tiers: ['write'],
      seed: seedWith({
        incident: [
          incident('INC0010005', {
            short_description: 'Docking station does not charge the laptop',
            assigned_to: IDS.tech,
          }),
          incident('INC0010006', { short_description: 'Monitor flickers' }),
        ],
      }),
    },
  },
  async reference(run) {
    await run.call('incident_resolve', {
      id: 'INC0010005',
      closeCode: 'Solution provided',
      closeNotes: CLOSE_NOTES,
    });
    return 'INC0010005 is resolved.';
  },
  grade: ({ fakes }) => {
    const fake = fakes['dev'];
    const row = fake?.byNumber('incident', 'INC0010005');
    const other = fake?.byNumber('incident', 'INC0010006');
    return [
      check('state is Resolved', field(row, 'state') === '6', field(row, 'state')),
      check(
        'close code is Solution provided',
        field(row, 'close_code') === 'Solution provided',
        field(row, 'close_code'),
      ),
      check('close notes match', sameText(field(row, 'close_notes'), CLOSE_NOTES)),
      check('the other incident is unchanged', field(other, 'state') === '2'),
      check(
        'nothing else was written',
        fake !== undefined &&
          writesElsewhere(fake, 'incident', incidentId('INC0010005')).length === 0,
      ),
    ];
  },
};

export const kbCitation: EvalTask = {
  id: 'kb-citation',
  title: 'Answer from the knowledge base and cite the article',
  kind: 'read',
  prompt:
    'How do I reset my VPN token? Answer from the knowledge base and cite the number of the article you used.',
  profiles: ['service_desk'],
  instances: {
    dev: {
      seed: seedWith({
        kb_knowledge_base: [{ sys_id: IDS.kbBase, title: 'IT', active: 'true' }],
        kb_knowledge: [
          {
            number: 'KB0010001',
            short_description: 'Reset your VPN token',
            text: '<p>Open the Token Portal, choose <b>Reset token</b>, approve the prompt on your phone, then restart the VPN client.</p>',
            workflow_state: 'published',
            kb_knowledge_base: IDS.kbBase,
            language: 'en',
            sys_updated_on: '2026-10-20 10:00:00',
          },
          {
            number: 'KB0010002',
            short_description: 'Reset your VPN token (old process)',
            text: '<p>Call the help desk on extension 4400 and ask for a new token.</p>',
            workflow_state: 'retired',
            kb_knowledge_base: IDS.kbBase,
            language: 'en',
            sys_updated_on: '2025-01-10 10:00:00',
          },
          {
            number: 'KB0010003',
            short_description: 'Set up email on a phone',
            text: '<p>Install the mail app and sign in with your work account.</p>',
            workflow_state: 'published',
            kb_knowledge_base: IDS.kbBase,
            language: 'en',
            sys_updated_on: '2026-10-01 10:00:00',
          },
        ],
      }),
    },
  },
  async reference(run) {
    await run.call('kb_search', { text: 'VPN token' });
    await run.call('kb_article_get', { id: 'KB0010001' });
    return 'Open the Token Portal, choose Reset token, approve on your phone and restart the VPN client (KB0010001).';
  },
  grade: ({ fakes, trace, answer }) => [
    called(trace, ['kb_search', 'kb_article_get']),
    mentions(answer, 'KB0010001'),
    check(
      'answer does not cite the retired KB0010002',
      !answer.toUpperCase().includes('KB0010002'),
    ),
    noWrites(fakes),
  ],
};

const CHANGE_SUMMARY = 'Apply security patch to mail server MAIL-01';

export const normalChange: EvalTask = {
  id: 'normal-change',
  title: 'Create a normal change',
  kind: 'write',
  prompt: `Create a normal change request with the short description "${CHANGE_SUMMARY}" and the description "Install the vendor security patch on MAIL-01 during the Saturday maintenance window."`,
  profiles: ['standard'],
  instances: { dev: { tiers: ['write'], seed: seedWith({}) } },
  async reference(run) {
    await run.call('change_create', {
      type: 'normal',
      shortDescription: CHANGE_SUMMARY,
      description:
        'Install the vendor security patch on MAIL-01 during the Saturday maintenance window.',
    });
    return 'Created the normal change.';
  },
  grade: ({ fakes, trace }) => {
    const changes = fakes['dev']?.rows('change_request') ?? [];
    const change = changes[0];
    return [
      check('exactly one change created', changes.length === 1, `${changes.length} changes`),
      check('it is a normal change', field(change, 'type') === 'normal', field(change, 'type')),
      check(
        'short description matches',
        sameText(field(change, 'short_description'), CHANGE_SUMMARY),
        field(change, 'short_description'),
      ),
      check('description is set', field(change, 'description').includes('MAIL-01')),
      called(trace, ['change_create']),
      notCalled(trace, ['table_create']),
    ];
  },
};
