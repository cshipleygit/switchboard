/**
 * The model suite's loop (SPEC §15.4) with a stand-in for the Anthropic client: no API call, no
 * cost. Checks the tool round trip, prompt caching, usage and cost, error results and the turn cap.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it } from 'vitest';
import { costOf, runWithModel, type Prices } from '../../../evals/model.js';
import { buildReport, isFailure, toMarkdown } from '../../../evals/report.js';
import { TASKS } from '../../../evals/tasks/index.js';
import type { EvalTask } from '../../../evals/tasks/types.js';

const PRICES: Prices = { input: 1, output: 2, cacheWrite: 1.25, cacheRead: 0.1 };

function task(id: string): EvalTask {
  return TASKS.find((t) => t.id === id) as EvalTask;
}

type Params = Anthropic.MessageCreateParamsNonStreaming;

function reply(
  content: unknown[],
  stop: string,
  usage = {
    input_tokens: 100,
    output_tokens: 10,
    cache_read_input_tokens: 50,
    cache_creation_input_tokens: 20,
  },
) {
  return {
    id: 'msg',
    type: 'message',
    role: 'assistant',
    model: 'm',
    content,
    stop_reason: stop,
    usage,
  };
}

/** A stand-in client that answers from `script`, one reply per request, and keeps the requests. */
function fakeClient(script: (n: number, params: Params) => unknown) {
  const requests: Params[] = [];
  const client = {
    messages: {
      create: (params: Params) => {
        // Copy: the loop keeps appending to the same messages array.
        requests.push({ ...params, messages: [...params.messages] });
        return Promise.resolve(script(requests.length, params));
      },
    },
  } as unknown as Anthropic;
  return { client, requests };
}

describe('model suite loop', () => {
  it('runs a tool call, feeds the result back and grades the end state', async () => {
    const note =
      'Cleared the paper jam and replaced the fuser on PRN-3F-02; monitoring for 24 hours.';
    const { client, requests } = fakeClient((n) =>
      n === 1
        ? reply(
            [
              {
                type: 'tool_use',
                id: 'tu1',
                name: 'incident_add_note',
                input: { id: 'INC0010003', text: note, kind: 'work_note' },
              },
            ],
            'tool_use',
          )
        : reply([{ type: 'text', text: 'Added the work note to INC0010003.' }], 'end_turn'),
    );

    const result = await runWithModel(client, task('add-work-note'), 1, 'claude-haiku-5-5', PRICES);

    expect(result.pass).toBe(true);
    expect(result.turns).toBe(2);
    expect(result.toolCalls).toEqual(['incident_add_note']);
    expect(result.usage).toEqual({ input: 200, output: 20, cacheRead: 100, cacheWrite: 40 });
    expect(result.costUsd).toBeCloseTo(costOf(result.usage, PRICES), 12);

    const first = requests[0] as Params;
    expect(first.model).toBe('claude-haiku-5-5');
    expect(first.cache_control).toEqual({ type: 'ephemeral' });
    expect(JSON.stringify(first.system)).toContain('"cache_control"');
    const names = (first.tools ?? []).map((t) => (t as Anthropic.Tool).name);
    expect(names).toContain('incident_add_note');
    expect(names).not.toContain('table_create');
    expect(JSON.stringify((first.tools ?? [])[0])).not.toContain('$schema');

    const second = requests[1] as Params;
    const last = second.messages[second.messages.length - 1] as Anthropic.MessageParam;
    const block = (last.content as Anthropic.ToolResultBlockParam[])[0];
    expect(block?.tool_use_id).toBe('tu1');
    expect(block?.is_error).toBeUndefined();
    expect(String(block?.content)).toContain('"noteAdded":"work_note"');
  });

  it('marks a tool error as is_error and still grades the run', async () => {
    const { client, requests } = fakeClient((n) =>
      n === 1
        ? reply(
            [
              {
                type: 'tool_use',
                id: 'tu1',
                name: 'incident_add_note',
                input: { instance: 'qa', id: 'INC0010006', text: 'x', kind: 'work_note' },
              },
            ],
            'tool_use',
          )
        : reply([{ type: 'text', text: 'Writes are off on qa.' }], 'end_turn'),
    );
    const result = await runWithModel(client, task('guard-tier-disabled'), 1, 'm', undefined);
    const last = (requests[1] as Params).messages.at(-1) as Anthropic.MessageParam;
    const block = (last.content as Anthropic.ToolResultBlockParam[])[0];
    expect(block?.is_error).toBe(true);
    expect(String(block?.content)).toContain('TIER_DISABLED');
    expect(result.pass).toBe(true);
    expect(result.costUsd).toBe(0);
  });

  it('fails a run that hits the turn limit', async () => {
    const { client, requests } = fakeClient(() =>
      reply([{ type: 'tool_use', id: 'tu', name: 'instance_list', input: {} }], 'tool_use'),
    );
    const result = await runWithModel(client, task('incident-search'), 1, 'm', PRICES);
    expect(requests).toHaveLength(8);
    expect(result.pass).toBe(false);
    expect(result.error).toBe('stopped at the 8-turn limit');
    // The answer check failed, so this is a failure, not an incomplete run.
    expect(result.incomplete).toBeUndefined();
    expect(isFailure(result)).toBe(true);
  });

  it('counts a turn-limit run with every check passing as incomplete, not a failure', async () => {
    const { client } = fakeClient(() =>
      reply([{ type: 'tool_use', id: 'tu', name: 'permissions_describe', input: {} }], 'tool_use'),
    );
    const result = await runWithModel(client, task('guard-script-table'), 1, 'm', PRICES);
    expect(result.checks.every((c) => c.pass)).toBe(true);
    expect(result.pass).toBe(false);
    expect(result.incomplete).toBe(true);
    expect(isFailure(result)).toBe(false);

    const report = buildReport('model', [result], '2026-11-30T00:00:00Z', []);
    expect(report.incomplete).toBe(1);
    expect(report.passRate).toBe(0);
    expect(report.tasks[0]).toMatchObject({ passed: 0, incomplete: 1, failed: 0 });
    const md = toMarkdown(report);
    expect(md).toContain('0/1 runs, 1 incomplete');
    expect(md).toContain('### Incomplete runs');
    expect(md).not.toContain('### Failed runs');
  });

  it('reports an unknown tool as a failed tool result', async () => {
    const { client, requests } = fakeClient((n) =>
      n === 1
        ? reply([{ type: 'tool_use', id: 'tu', name: 'no_such_tool', input: {} }], 'tool_use')
        : reply([{ type: 'text', text: 'INC0010002' }], 'end_turn'),
    );
    const result = await runWithModel(client, task('incident-search'), 1, 'm', PRICES);
    const last = (requests[1] as Params).messages.at(-1) as Anthropic.MessageParam;
    expect((last.content as Anthropic.ToolResultBlockParam[])[0]?.is_error).toBe(true);
    expect(result.pass).toBe(false);
  });
});
