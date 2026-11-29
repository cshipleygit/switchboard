/** Synthetic agent steps in the shape the AI Agent node reports MCP Client Tool calls. */
export const SUBJECT = 'INC0000001';
export type Json = Record<string, unknown>;

export const step = (tool: string, structuredContent: Json) => ({
  action: { tool: `switchboard_${tool}` },
  observation: JSON.stringify([{ response: [], structuredContent }]),
});
export const read = step('incident_get', {
  record: { number: SUBJECT, description: 'see INC0000099' },
  journal: { entries: [] },
});
export const search = step('incident_search', {
  records: [{ number: { value: 'INC0000002', display_value: 'INC0000002' } }],
});
export const article = step('kb_article_get', { article: { number: 'KB0000003' } });
export const failedRead = {
  action: { tool: 'switchboard_incident_get', errored: true },
  observation: JSON.stringify([{ error: 'Error NOT_FOUND: no such record' }]),
};
export const authError = {
  action: { tool: 'switchboard_kb_search' },
  observation: JSON.stringify([
    { error: 'Error AUTH_FAILED: Authentication failed for instance pdi' },
  ]),
};
export const authErrorData = {
  action: { tool: 'switchboard_kb_search' },
  observation: JSON.stringify([{ structuredContent: { error: { code: 'AUTH_FAILED' } } }]),
};
export const unreadable = { action: { tool: 'switchboard_kb_search' }, observation: 'not json' };

/** [draft, steps] pairs covering every branch of the check. */
export const CASES: Array<[string, unknown, unknown[]]> = [
  [
    'all cited records returned',
    `Summary [${SUBJECT}]. Related [INC0000002], [kb0000003].`,
    [read, search, article],
  ],
  ['number only inside record text', `[${SUBJECT}] and [INC0000099] and [KB0000042]`, [read]],
  ['failed call', `[${SUBJECT}]`, [failedRead]],
  ['empty draft', '', [read]],
  ['no citation', 'No numbers here.', [read]],
  ['subject not read', '[INC0000002]', [search]],
  ['no steps', `[${SUBJECT}]`, []],
  ['draft not a string', undefined, [read]],
  ['sign-in failure (text)', `[${SUBJECT}]`, [read, authError]],
  ['sign-in failure (data)', `[${SUBJECT}]`, [read, authErrorData]],
  ['unreadable observation', `[${SUBJECT}]`, [read, unreadable]],
];
