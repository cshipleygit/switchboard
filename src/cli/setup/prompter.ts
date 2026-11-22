/**
 * Interactive questions for the setup wizard. The wizard talks to the `Prompter` interface; tests
 * script it. `readlinePrompter` is the real one (stdin/stdout, masked input for secrets).
 */
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

export interface Choice<T extends string> {
  readonly value: T;
  readonly label: string;
}

export interface Prompter {
  /** A free-text answer. `secret` masks the input. An empty answer returns the default (or ''). */
  ask(question: string, options?: { default?: string; secret?: boolean }): Promise<string>;
  /** Pick one. With no `default`, an answer is required. */
  choose<T extends string>(
    question: string,
    choices: readonly Choice<T>[],
    options?: { default?: T },
  ): Promise<T>;
  /** Pick any number (including none). */
  chooseMany<T extends string>(question: string, choices: readonly Choice<T>[]): Promise<T[]>;
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
}

/** The user closed the input (Ctrl+D) or the script ran out of answers. */
export class PromptAborted extends Error {
  constructor() {
    super('setup cancelled');
    this.name = 'PromptAborted';
  }
}

export interface ReadlineStreams {
  readonly input: NodeJS.ReadableStream;
  readonly output: NodeJS.WritableStream;
}

export function readlinePrompter(streams: ReadlineStreams): Prompter & { close(): void } {
  let muted = false;
  const sink = new Writable({
    write(chunk, _enc, cb) {
      if (!muted) streams.output.write(chunk as Buffer);
      cb();
    },
  });
  const rl = createInterface({ input: streams.input, output: sink, terminal: false });
  // Lines are queued, so piped input that arrives faster than the questions isn't lost.
  const queue: string[] = [];
  let waiter: ((text: string | null) => void) | undefined;
  let closed = false;
  rl.on('line', (text) => {
    if (waiter !== undefined) {
      const w = waiter;
      waiter = undefined;
      w(text);
    } else queue.push(text);
  });
  rl.once('close', () => {
    closed = true;
    const w = waiter;
    waiter = undefined;
    w?.(null);
  });

  async function line(prompt: string, secret = false): Promise<string> {
    streams.output.write(prompt);
    muted = secret;
    try {
      const queued = queue.shift();
      const answer =
        queued ??
        (closed
          ? null
          : await new Promise<string | null>((resolve) => {
              waiter = resolve;
            }));
      if (answer === null) throw new PromptAborted();
      return answer.trim();
    } finally {
      muted = false;
      if (secret) streams.output.write('\n');
    }
  }

  const prompter: Prompter & { close(): void } = {
    async ask(question, options = {}) {
      const hint = options.default === undefined ? '' : ` [${options.default}]`;
      const answer = await line(`${question}${hint}: `, options.secret === true);
      return answer === '' ? (options.default ?? '') : answer;
    },
    async choose(question, choices, options = {}) {
      for (;;) {
        streams.output.write(`${question}\n`);
        choices.forEach((c, i) => {
          const mark = c.value === options.default ? ' (default)' : '';
          streams.output.write(`  ${String(i + 1)}) ${c.label}${mark}\n`);
        });
        const answer = await line('Number: ');
        if (answer === '' && options.default !== undefined) return options.default;
        const picked = choices[Number(answer) - 1];
        if (/^\d+$/.test(answer) && picked !== undefined) return picked.value;
        streams.output.write('Please enter one of the numbers shown.\n');
      }
    },
    async chooseMany(question, choices) {
      for (;;) {
        streams.output.write(`${question}\n`);
        choices.forEach((c, i) => streams.output.write(`  ${String(i + 1)}) ${c.label}\n`));
        const answer = await line('Numbers separated by commas, or Enter for none: ');
        if (answer === '') return [];
        const picked = answer.split(',').map((s) => s.trim());
        const values: string[] = [];
        let ok = true;
        for (const p of picked) {
          const c = /^\d+$/.test(p) ? choices[Number(p) - 1] : undefined;
          if (c === undefined) ok = false;
          else if (!values.includes(c.value)) values.push(c.value);
        }
        if (ok) return values as never[];
        streams.output.write('Please enter numbers from the list.\n');
      }
    },
    async confirm(question, defaultYes) {
      for (;;) {
        const answer = (await line(`${question} [${defaultYes ? 'Y/n' : 'y/N'}]: `)).toLowerCase();
        if (answer === '') return defaultYes;
        if (answer === 'y' || answer === 'yes') return true;
        if (answer === 'n' || answer === 'no') return false;
      }
    },
    close: () => rl.close(),
  };
  return prompter;
}
