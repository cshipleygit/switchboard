import { PromptAborted, type Prompter } from '../../src/cli/setup/prompter.js';

/** A prompter that answers from a script, in order, and records the questions. */
export interface ScriptedPrompter extends Prompter {
  readonly asked: string[];
  remaining(): number;
}

export function scriptedPrompter(
  answers: readonly (string | boolean | string[])[],
): ScriptedPrompter {
  const queue = [...answers];
  const asked: string[] = [];
  const next = (question: string): string | boolean | string[] => {
    asked.push(question);
    if (queue.length === 0) throw new PromptAborted();
    return queue.shift() as string | boolean | string[];
  };
  return {
    asked,
    remaining: () => queue.length,
    ask: (q, options) => {
      const a = next(q);
      if (typeof a !== 'string') throw new Error(`script: expected a string for "${q}"`);
      return Promise.resolve(a === '' ? (options?.default ?? '') : a);
    },
    choose: (q, choices) => {
      const a = next(q);
      const hit = choices.find((c) => c.value === a);
      if (hit === undefined) {
        throw new Error(`script: "${String(a)}" is not a choice for "${q}"`);
      }
      return Promise.resolve(hit.value);
    },
    chooseMany: (q, choices) => {
      const a = next(q);
      if (!Array.isArray(a)) throw new Error(`script: expected a list for "${q}"`);
      for (const v of a) {
        if (!choices.some((c) => c.value === v)) throw new Error(`script: bad choice ${v}`);
      }
      return Promise.resolve(a as never[]);
    },
    confirm: (q) => {
      const a = next(q);
      if (typeof a !== 'boolean') throw new Error(`script: expected a boolean for "${q}"`);
      return Promise.resolve(a);
    },
  };
}
