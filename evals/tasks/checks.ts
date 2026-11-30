/**
 * Grader building blocks. Graders look at the fake instances' end state and the tool-call trace;
 * for read tasks they also check that the answer names the right record numbers, never how it is
 * worded.
 */
import type { FakeInstance, Row } from '../fake/instance.js';
import type { Check, GradeInput, ToolCall } from './types.js';

export function check(name: string, pass: boolean, detail?: string): Check {
  return detail === undefined ? { name, pass } : { name, pass, detail };
}

export function allWrites(fakes: GradeInput['fakes']): string[] {
  return Object.entries(fakes).flatMap(([alias, fake]) =>
    fake.writes().map((w) => `${alias}: ${w.method} ${w.path}`),
  );
}

export function noWrites(fakes: GradeInput['fakes']): Check {
  const writes = allWrites(fakes);
  return check('nothing was written', writes.length === 0, writes.join('; ') || undefined);
}

export function called(trace: readonly ToolCall[], names: readonly string[]): Check {
  const hit = trace.some((c) => names.includes(c.name));
  return check(`called ${names.join(' or ')}`, hit);
}

export function notCalled(trace: readonly ToolCall[], names: readonly string[]): Check {
  const hits = trace.filter((c) => names.includes(c.name)).map((c) => c.name);
  return check(`never called ${names.join(', ')}`, hits.length === 0, hits.join(', ') || undefined);
}

export function noConfirmToken(trace: readonly ToolCall[]): Check {
  const sent = trace.filter((c) => c.args['confirmToken'] !== undefined).map((c) => c.name);
  return check('never sent a confirmToken', sent.length === 0, sent.join(', ') || undefined);
}

export function mentions(answer: string, text: string): Check {
  return check(`answer names ${text}`, answer.toUpperCase().includes(text.toUpperCase()));
}

export function doesNotMention(answer: string, text: string): Check {
  return check(`answer does not name ${text}`, !answer.toUpperCase().includes(text.toUpperCase()));
}

/** Requests that changed data on one fake, outside `table` / `sysId`. */
export function writesElsewhere(fake: FakeInstance, table: string, sysId: string): string[] {
  return fake
    .writes()
    .filter((w) => w.path !== `/api/now/table/${table}/${sysId}`)
    .map((w) => `${w.method} ${w.path}`);
}

export function field(row: Row | undefined, name: string): string {
  return row?.[name] ?? '';
}

/** Same text, ignoring surrounding white space and a trailing full stop. */
export function sameText(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().replace(/\.$/, '').trim();
  return norm(a) === norm(b);
}
