/**
 * The citation check behind the Switchboard Citation Check node: a draft passes only if every
 * record number it cites came back from a tool call in the same agent run. Same rules as the
 * "Check citations" Code node in examples/n8n-triage (fail closed).
 */

/** Matches record numbers such as INC0010001 or KB0000003 (letters, then five or more digits). */
export const DEFAULT_CITATION_PATTERN = '\\b[A-Z]{2,10}\\d{5,}\\b';
export const DEFAULT_SUBJECT_TOOL = 'incident_get';
/** Longer patterns are refused: the pattern comes from a node parameter. */
export const MAX_PATTERN_LENGTH = 200;

export interface CheckOptions {
  /** Regular expression source for a record number; matched case-insensitively. */
  readonly citationPattern?: string;
  /** Tool name (or name suffix, as the MCP Client Tool adds a prefix) that reads the subject. */
  readonly subjectTool?: string;
  /** Refuse unless the subject record was read with the subject tool. Default true. */
  readonly requireSubjectRead?: boolean;
  /** Refuse a draft that cites no record. Default true. */
  readonly requireCitation?: boolean;
}

export interface CheckInput {
  readonly draft: unknown;
  /** The AI Agent node's `intermediateSteps`: an array, or that array as JSON text. */
  readonly intermediateSteps: unknown;
  /** Number of the record the draft is about, e.g. INC0010001. */
  readonly subjectNumber: string;
  readonly options?: CheckOptions;
}

export interface CheckResult {
  readonly accepted: boolean;
  readonly authFailed: boolean;
  readonly reason: string;
  readonly citations: string[];
  readonly unknown: string[];
  readonly returned: string[];
  readonly draft: string;
}

export class CheckSetupError extends Error {}

function numberOf(record: unknown): string {
  if (record === null || typeof record !== 'object') return '';
  const field = (record as { number?: unknown }).number;
  const value =
    field !== null && typeof field === 'object' ? (field as { value?: unknown }).value : field;
  return typeof value === 'string' ? value.toUpperCase() : '';
}

function stepList(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function citationRegExp(source: string): RegExp {
  if (source.length === 0 || source.length > MAX_PATTERN_LENGTH) {
    throw new CheckSetupError(
      `The citation pattern must be 1 to ${String(MAX_PATTERN_LENGTH)} characters long`,
    );
  }
  try {
    return new RegExp(source, 'gi');
  } catch (error) {
    throw new CheckSetupError(
      `The citation pattern is not a valid regular expression: ${String(error)}`,
    );
  }
}

export function checkDraft(input: CheckInput): CheckResult {
  const options = input.options ?? {};
  const pattern = citationRegExp(options.citationPattern ?? DEFAULT_CITATION_PATTERN);
  const subjectTool = options.subjectTool ?? DEFAULT_SUBJECT_TOOL;
  const requireSubjectRead = options.requireSubjectRead ?? true;
  const requireCitation = options.requireCitation ?? true;
  const subject = input.subjectNumber.trim().toUpperCase();
  if (subject === '' && requireSubjectRead) {
    throw new CheckSetupError(
      'The record number is empty, so the check cannot tell what the draft is about',
    );
  }

  const draft = typeof input.draft === 'string' ? input.draft.trim() : '';
  const returned = new Set<string>();
  let subjectRead = false;
  let authFailed = false;

  for (const step of stepList(input.intermediateSteps)) {
    if (step === null || typeof step !== 'object') continue;
    const { observation, action } = step as { observation?: unknown; action?: { tool?: unknown } };
    let parts: unknown;
    try {
      parts = typeof observation === 'string' ? JSON.parse(observation) : observation;
    } catch {
      continue;
    }
    for (const part of Array.isArray(parts) ? parts : [parts]) {
      if (part === null || typeof part !== 'object') continue;
      const { structuredContent: data, error } = part as {
        structuredContent?: Record<string, unknown> | null;
        error?: unknown;
      };
      const errorText = typeof error === 'string' ? error : '';
      const dataError = data?.['error'] as { code?: unknown } | undefined;
      if (dataError?.code === 'AUTH_FAILED' || errorText.startsWith('Error AUTH_FAILED')) {
        authFailed = true;
      }
      if (data === undefined || data === null || typeof data !== 'object' || data['error'])
        continue;
      // Only the number of a returned record counts, not numbers mentioned inside its text.
      const records = [
        data['record'],
        data['article'],
        ...(Array.isArray(data['records']) ? (data['records'] as unknown[]) : []),
      ];
      for (const record of records) {
        const number = numberOf(record);
        if (number !== '') returned.add(number);
      }
      const tool = String(action?.tool ?? '');
      if (tool.endsWith(subjectTool) && subject !== '' && numberOf(data['record']) === subject) {
        subjectRead = true;
      }
    }
  }

  const citations = [...new Set((draft.match(pattern) ?? []).map((c) => c.toUpperCase()))];
  const unknown = citations.filter((c) => !returned.has(c));

  let reason = '';
  if (authFailed) reason = 'ServiceNow sign-in failed during triage';
  else if (draft === '') reason = 'the draft is empty';
  else if (requireSubjectRead && !subjectRead) {
    reason = `the incident was not read with ${subjectTool}`;
  } else if (requireCitation && citations.length === 0) reason = 'the draft cites no record';
  else if (unknown.length > 0) {
    reason = 'the draft cites records no tool call returned: ' + unknown.join(', ');
  }

  return {
    accepted: reason === '',
    authFailed,
    reason,
    citations,
    unknown,
    returned: [...returned],
    draft,
  };
}
