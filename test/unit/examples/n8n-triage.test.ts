/**
 * The n8n triage example (M31): the committed workflow file, the code inside its Code nodes
 * (run here with synthetic data in the shapes n8n passes) and the seed script's pure parts.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  isSeed,
  pollArguments,
  SEED_MARK,
  SEEDS,
  WORKFLOW_FILE,
} from '../../../scripts/pdi-n8n-seed.js';
import { incidentGet, incidentSearch } from '../../../src/tools/incident/read.js';
import { kbArticleGet, kbSearch } from '../../../src/tools/knowledge/read.js';

interface Node {
  readonly name: string;
  readonly type: string;
  readonly parameters: Record<string, unknown>;
  readonly credentials?: unknown;
}
interface Workflow {
  readonly active: boolean;
  readonly nodes: Node[];
  readonly connections: Record<string, Record<string, Array<Array<{ node: string }>>>>;
  readonly pinData: Record<string, unknown>;
}

type Json = Record<string, unknown>;
type CodeNode = (input: unknown, json: Json, lookup: unknown) => Promise<unknown>;

const raw = await readFile(WORKFLOW_FILE, 'utf8');
const workflow = JSON.parse(raw) as Workflow;

function node(name: string): Node {
  const found = workflow.nodes.find((n) => n.name === name);
  if (found === undefined) throw new Error(`no node ${name}`);
  return found;
}
const targets = (name: string, output = 0): string[] =>
  (workflow.connections[name]?.['main']?.[output] ?? []).map((t) => t.node);

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'swb-n8n-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

let modules = 0;
/** Loads a Code node's body as a module, so the committed text is what runs. */
async function load(name: string): Promise<CodeNode> {
  const code = node(name).parameters['jsCode'] as string;
  const file = join(dir, `code-${String((modules += 1))}.mjs`);
  await writeFile(file, `export default async function ($input, $json, $) {\n${code}\n}\n`);
  const loaded = (await import(pathToFileURL(file).href)) as { default: CodeNode };
  return loaded.default;
}
const firstItem = (json: Json) => ({ first: () => ({ json }) });

describe('triage workflow file', () => {
  it('is inactive and carries no credentials or pinned data', () => {
    expect(workflow.active).toBe(false);
    expect(workflow.pinData).toEqual({});
    expect(workflow.nodes.filter((n) => n.credentials !== undefined)).toEqual([]);
  });

  it('only talks to the read endpoint', () => {
    const urls = workflow.nodes.flatMap((n) => {
      const url = n.parameters['endpointUrl'];
      return typeof url === 'string' ? [url] : [];
    });
    expect(urls).toEqual([
      'http://host.docker.internal:8765/mcp',
      'http://host.docker.internal:8765/mcp',
    ]);
    expect(raw).not.toContain('8767');
  });

  it('gives the agent exactly four tools, all of them read tier', () => {
    const params = node('switchboard').parameters;
    expect(params['include']).toBe('selected'); // an empty list would mean "all" in n8n
    const defs = [incidentGet, incidentSearch, kbSearch, kbArticleGet];
    expect(params['includeTools']).toEqual([
      'incident_get',
      'incident_search',
      'kb_search',
      'kb_article_get',
    ]);
    expect(defs.map((d) => d.tier)).toEqual(['read', 'read', 'read', 'read']);
  });

  it('polls for new test incidents with arguments the tool accepts', () => {
    const args = pollArguments(workflow);
    expect(args).toMatchObject({
      query: 'short_descriptionSTARTSWITH[switchboard-verify]',
      state: 'New',
    });
    expect(incidentSearch.inputSchema.strict().safeParse(args).success).toBe(true);
  });

  it('asks for claude-opus-5-5 with adaptive thinking and keeps the intermediate steps', () => {
    expect(node('Anthropic Chat Model').parameters).toMatchObject({
      model: { value: 'claude-opus-5-5' },
      options: { thinkingMode: 'adaptive' },
    });
    expect(node('Draft triage note').parameters['options']).toMatchObject({
      returnIntermediateSteps: true,
    });
  });

  it('connects only nodes that exist', () => {
    const names = new Set(workflow.nodes.map((n) => n.name));
    for (const [from, byType] of Object.entries(workflow.connections)) {
      expect(names).toContain(from);
      for (const output of Object.values(byType).flat(2)) expect(names).toContain(output.node);
    }
  });

  it('checks the breaker before polling and opens it from both failure paths', () => {
    expect(targets('Breaker table')).toEqual(['Breaker closed?']);
    expect(targets('Breaker closed?')).toEqual(['Poll new incidents']);
    expect(targets('Poll new incidents', 1)).toEqual(['Read poll error']);
    expect(targets('Poll sign-in failed?', 0)).toEqual(['Open circuit breaker']);
    expect(targets('Sign-in failed during triage?', 0)).toEqual(['Open circuit breaker']);
    expect(targets('Skip already drafted', 0)).toEqual(['Draft triage note']);
    expect(targets('Draft accepted?', 0)).toEqual(['Draft ready']);
    expect(targets('Draft accepted?', 1)).toEqual(['Stop: draft rejected']);
  });
});

describe('List new incidents', () => {
  const record = (number: string, short: string) => ({
    sys_id: `id-${number}`,
    number,
    short_description: short,
  });

  it('keeps only records with the test prefix', async () => {
    const run = await load('List new incidents');
    const out = await run(
      firstItem({
        structuredContent: {
          records: [
            record('INC0000001', '[switchboard-verify] n8n: one'),
            record('INC0000002', 'Printer is broken'),
          ],
        },
      }),
      {},
      undefined,
    );
    expect(out).toEqual([{ json: { sys_id: 'id-INC0000001', number: 'INC0000001' } }]);
  });

  it('fails when there is no record list (a connection error passes the input through)', async () => {
    const run = await load('List new incidents');
    await expect(run(firstItem({ id: 1 }), {}, undefined)).rejects.toThrow('no record list');
  });
});

describe('Read poll error', () => {
  it.each([
    ['Error AUTH_FAILED: Authentication failed for instance pdi', true],
    ['Error SN_UNAVAILABLE: the instance mentioned AUTH_FAILED', false],
    ['fetch failed', false],
  ])('classifies %s', async (message, authFailed) => {
    const run = await load('Read poll error');
    const out = await run(firstItem({ error: { message } }), {}, undefined);
    expect(out).toEqual([{ json: { authFailed, message } }]);
  });
});

describe('Check citations', () => {
  const SUBJECT = 'INC0000001';
  const lookup = () => ({ item: { json: { sys_id: 'abc', number: SUBJECT } } });

  /** One intermediate step as the AI Agent node reports an MCP tool call. */
  const step = (tool: string, structuredContent: Json) => ({
    action: { tool: `switchboard_${tool}` },
    observation: JSON.stringify([{ response: [], structuredContent }]),
  });
  const read = step('incident_get', {
    record: { number: SUBJECT, description: 'see INC0000099' },
    journal: { entries: [] },
  });
  const search = step('incident_search', {
    records: [{ number: { value: 'INC0000002', display_value: 'INC0000002' } }],
  });
  const article = step('kb_article_get', { article: { number: 'KB0000003' } });

  async function check(output: unknown, intermediateSteps: unknown[]): Promise<Json> {
    const run = await load('Check citations');
    const out = (await run(undefined, { output, intermediateSteps }, lookup)) as { json: Json };
    return out.json;
  }

  it('accepts a draft whose citations all came from tool calls', async () => {
    const out = await check(`Summary [${SUBJECT}]. Related [INC0000002], [kb0000003].`, [
      read,
      search,
      article,
    ]);
    expect(out).toMatchObject({
      accepted: true,
      authFailed: false,
      reason: '',
      number: SUBJECT,
      citations: [SUBJECT, 'INC0000002', 'KB0000003'],
      unknown: [],
    });
  });

  it('rejects a number no tool call returned, even one found inside record text', async () => {
    const out = await check(`[${SUBJECT}] and [INC0000099] and [KB0000042]`, [read]);
    expect(out).toMatchObject({ accepted: false, unknown: ['INC0000099', 'KB0000042'] });
    expect(out['reason']).toContain('INC0000099');
  });

  it('does not count the records of a failed call', async () => {
    const failed = {
      action: { tool: 'switchboard_incident_get', errored: true },
      observation: JSON.stringify([{ error: 'Error NOT_FOUND: no such record' }]),
    };
    const out = await check(`[${SUBJECT}]`, [failed]);
    expect(out).toMatchObject({ accepted: false, unknown: [SUBJECT] });
  });

  it.each([
    ['', [read], 'the draft is empty'],
    ['No numbers here.', [read], 'the draft cites no record'],
    ['[INC0000002]', [search], 'the incident was not read with incident_get'],
    [`[${SUBJECT}]`, [], 'the incident was not read with incident_get'],
    [undefined, [read], 'the draft is empty'],
  ])('rejects %j', async (output, steps, reason) => {
    expect(await check(output, steps)).toMatchObject({ accepted: false, reason });
  });

  it.each([
    [[{ error: 'Error AUTH_FAILED: Authentication failed for instance pdi' }]],
    [[{ structuredContent: { error: { code: 'AUTH_FAILED' } } }]],
  ])('reports a sign-in failure from a tool call', async (parts) => {
    const failed = {
      action: { tool: 'switchboard_kb_search' },
      observation: JSON.stringify(parts),
    };
    const out = await check(`[${SUBJECT}]`, [read, failed]);
    expect(out).toMatchObject({ accepted: false, authFailed: true });
  });

  it('ignores an unreadable observation and record text that mentions AUTH_FAILED', async () => {
    const odd = { action: { tool: 'switchboard_kb_search' }, observation: 'not json' };
    const text = step('kb_article_get', {
      article: { number: 'KB0000003', text: 'Error AUTH_FAILED means a bad password' },
    });
    const out = await check(`[${SUBJECT}]`, [read, odd, text]);
    expect(out).toMatchObject({ accepted: true, authFailed: false });
  });
});

describe('seed script', () => {
  it('creates one New incident, last, and resolved ones before it', () => {
    expect(SEEDS.filter((s) => s.closeNotes === undefined)).toEqual([SEEDS.at(-1)]);
    expect(SEEDS.length).toBeGreaterThan(1);
    for (const seed of SEEDS) {
      expect(isSeed({ short_description: seed.short_description })).toBe(true);
    }
    expect(SEED_MARK.startsWith('[switchboard-verify]')).toBe(true);
  });

  it('treats only its own records as seeds', () => {
    expect(isSeed({ short_description: '[switchboard-verify] M12 incident' })).toBe(false);
    expect(isSeed({ short_description: `about ${SEED_MARK}` })).toBe(false);
    expect(isSeed({})).toBe(false);
  });

  it('fails when the workflow has no poll node', () => {
    expect(() => pollArguments({ nodes: [] })).toThrow('poll node');
  });
});
