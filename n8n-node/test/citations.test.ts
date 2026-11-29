import { describe, expect, it } from 'vitest';

import {
  CheckSetupError,
  checkDraft,
  MAX_PATTERN_LENGTH,
} from '../nodes/SwitchboardCitationCheck/citations';
import { article, authError, read, search, step, SUBJECT } from './fixtures';

const check = (draft: unknown, intermediateSteps: unknown, options = {}) =>
  checkDraft({ draft, intermediateSteps, subjectNumber: SUBJECT, options });

describe('checkDraft', () => {
  it('accepts a draft whose citations all came from tool calls', () => {
    const out = check(`Summary [${SUBJECT}]. Related [INC0000002], [kb0000003].`, [
      read,
      search,
      article,
    ]);
    expect(out).toMatchObject({
      accepted: true,
      authFailed: false,
      reason: '',
      citations: [SUBJECT, 'INC0000002', 'KB0000003'],
      unknown: [],
    });
    expect(out.returned.sort()).toEqual([SUBJECT, 'INC0000002', 'KB0000003'].sort());
  });

  it('rejects a number found only inside record text', () => {
    const out = check(`[${SUBJECT}] [INC0000099]`, [read]);
    expect(out).toMatchObject({ accepted: false, unknown: ['INC0000099'] });
    expect(out.reason).toBe('the draft cites records no tool call returned: INC0000099');
  });

  it('reads intermediate steps given as JSON text', () => {
    expect(check(`[${SUBJECT}]`, JSON.stringify([read])).accepted).toBe(true);
  });

  it.each([[null], [42], ['not json'], ['{"a":1}'], ['']])('treats %j steps as none', (steps) => {
    expect(check(`[${SUBJECT}]`, steps)).toMatchObject({
      accepted: false,
      reason: 'the incident was not read with incident_get',
    });
  });

  it('skips steps and parts that are not objects, and observations given as objects', () => {
    const asObject = {
      action: { tool: 'switchboard_incident_get' },
      observation: [{ structuredContent: { record: { number: SUBJECT } } }],
    };
    const odd = [
      null,
      'x',
      {
        action: { tool: 'x' },
        observation: JSON.stringify([null, 1, { structuredContent: null }]),
      },
    ];
    expect(check(`[${SUBJECT}]`, [...odd, asObject]).accepted).toBe(true);
  });

  it('matches the record number case-insensitively and trims the draft', () => {
    const out = checkDraft({
      draft: `  [inc0000001]  `,
      intermediateSteps: [read],
      subjectNumber: ' inc0000001 ',
    });
    expect(out).toMatchObject({ accepted: true, draft: '[inc0000001]', citations: [SUBJECT] });
  });

  it('lets a sign-in failure win over every other reason', () => {
    expect(check('', [authError])).toMatchObject({
      accepted: false,
      authFailed: true,
      reason: 'ServiceNow sign-in failed during triage',
    });
  });

  it('can drop the subject-read and at-least-one-citation rules', () => {
    const relaxed = { requireSubjectRead: false, requireCitation: false };
    expect(check('Nothing cited.', [], relaxed).accepted).toBe(true);
    expect(
      checkDraft({
        draft: '[INC0000002]',
        intermediateSteps: [search],
        subjectNumber: '',
        options: relaxed,
      }).accepted,
    ).toBe(true);
    expect(check('[INC0000077]', [], relaxed).accepted).toBe(false);
  });

  it('uses another read tool and citation pattern when set', () => {
    const change = step('change_get', { record: { number: 'CHG0000005' } });
    const out = checkDraft({
      draft: 'See CHG0000005.',
      intermediateSteps: [change],
      subjectNumber: 'CHG0000005',
      options: { subjectTool: 'change_get', citationPattern: '\\bCHG\\d{7}\\b' },
    });
    expect(out.accepted).toBe(true);
    expect(check(`[${SUBJECT}]`, [read], { subjectTool: 'change_get' }).reason).toBe(
      'the incident was not read with change_get',
    );
  });

  it.each([[''], ['('], ['a'.repeat(MAX_PATTERN_LENGTH + 1)]])(
    'refuses the citation pattern %j',
    (pattern) => {
      expect(() => check(`[${SUBJECT}]`, [read], { citationPattern: pattern })).toThrow(
        CheckSetupError,
      );
    },
  );

  it('refuses an empty record number when the record must be read', () => {
    expect(() => checkDraft({ draft: 'x', intermediateSteps: [], subjectNumber: '  ' })).toThrow(
      CheckSetupError,
    );
  });
});
