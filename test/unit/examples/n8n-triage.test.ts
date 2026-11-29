/**
 * The n8n triage example (M31 read path, M32 approval and write-back): the committed workflow
 * files, the code inside their Code nodes and expressions (run here with synthetic data in the
 * shapes n8n passes) and the seed script's pure parts.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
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
import { incidentAddNote } from '../../../src/tools/incident/write.js';
import { kbArticleGet, kbSearch } from '../../../src/tools/knowledge/read.js';

interface Node {
  readonly name: string;
  readonly type: string;
  readonly typeVersion: number;
  readonly parameters: Record<string, unknown>;
  readonly credentials?: unknown;
  readonly onError?: string;
  readonly retryOnFail?: boolean;
  readonly executeOnce?: boolean;
}
interface Workflow {
  readonly id: string;
  readonly active: boolean;
  readonly nodes: Node[];
  readonly connections: Record<string, Record<string, Array<Array<{ node: string }>>>>;
  readonly settings: Record<string, unknown>;
  readonly pinData: Record<string, unknown>;
}

type Json = Record<string, unknown>;
type CodeNode = (
  input: unknown,
  json: Json,
  lookup: unknown,
  execution?: unknown,
) => Promise<unknown>;

const raw = await readFile(WORKFLOW_FILE, 'utf8');
const workflow = JSON.parse(raw) as Workflow;
const ERROR_FILE = join(dirname(WORKFLOW_FILE), 'error-handler.json');
const errorRaw = await readFile(ERROR_FILE, 'utf8');
const errorWorkflow = JSON.parse(errorRaw) as Workflow;

function node(name: string, from: Workflow = workflow): Node {
  const found = from.nodes.find((n) => n.name === name);
  if (found === undefined) throw new Error(`no node ${name}`);
  return found;
}
const targets = (name: string, output = 0, from: Workflow = workflow): string[] =>
  (from.connections[name]?.['main']?.[output] ?? []).map((t) => t.node);
/** Every node with a main connection into `name`. */
const sources = (name: string): string[] =>
  Object.entries(workflow.connections).flatMap(([from, byType]) =>
    (byType['main'] ?? []).flat().some((t) => t.node === name) ? [from] : [],
  );

let dir: string;
beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'swb-n8n-'));
});
afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

let modules = 0;
async function importModule<T>(source: string): Promise<T> {
  const file = join(dir, `code-${String((modules += 1))}.mjs`);
  await writeFile(file, source);
  const loaded = (await import(pathToFileURL(file).href)) as { default: T };
  return loaded.default;
}
/** Loads a Code node's body as a module, so the committed text is what runs. */
async function load(name: string, from: Workflow = workflow): Promise<CodeNode> {
  const code = node(name, from).parameters['jsCode'] as string;
  return importModule<CodeNode>(
    `export default async function ($input, $json, $, $execution) {\n${code}\n}\n`,
  );
}
/** Loads an `={{ … }}` parameter as a function of n8n's `$`, so the committed text is what runs. */
async function expression(name: string, parameter: string): Promise<(lookup: unknown) => unknown> {
  const text = node(name).parameters[parameter];
  const body = typeof text === 'string' ? /^=\{\{([\s\S]*)\}\}$/.exec(text)?.[1] : undefined;
  if (body === undefined) throw new Error(`${name}.${parameter} is not an expression`);
  return importModule(`export default ($) => (${body});\n`);
}
const firstItem = (json: Json) => ({ first: () => ({ json }) });
const items = (...list: Json[]) => ({
  all: () => list.map((json) => ({ json })),
  first: () => ({ json: list[0] }),
});
/** n8n's `$('Node')` for nodes that ran earlier, each with one output item. */
const ran =
  (outputs: Record<string, Json>) =>
  (name: string): unknown => {
    const json = outputs[name];
    if (json === undefined) throw new Error(`node ${name} did not run`);
    return { first: () => ({ json }), item: { json } };
  };

describe('triage workflow file', () => {
  it.each([
    ['triage', workflow],
    ['error handler', errorWorkflow],
  ])('%s is inactive and carries no credentials or pinned data', (_name, file) => {
    expect(file.active).toBe(false);
    expect(file.pinData).toEqual({});
    expect(file.nodes.filter((n) => n.credentials !== undefined)).toEqual([]);
  });

  it.each([
    ['triage', workflow],
    ['error handler', errorWorkflow],
  ])('%s keeps only the fields an import needs (no n8n instance metadata)', (_name, file) => {
    expect(Object.keys(file).sort()).toEqual(
      ['active', 'connections', 'id', 'name', 'nodes', 'pinData', 'settings'].sort(),
    );
  });

  it.each([
    ['triage.json', 0],
    ['error-handler.json', 1],
  ])('%s has %i Error Trigger nodes', (name, count) => {
    const file = name === 'triage.json' ? workflow : errorWorkflow;
    expect(file.nodes.filter((n) => n.type === 'n8n-nodes-base.errorTrigger')).toHaveLength(count);
  });

  it('every node is connected (no stray nodes from a copy and paste)', () => {
    for (const file of [workflow, errorWorkflow]) {
      const linked = new Set<string>(Object.keys(file.connections));
      for (const outputs of Object.values(file.connections))
        for (const branches of Object.values(outputs))
          for (const branch of branches) for (const c of branch) linked.add(c.node);
      expect(file.nodes.map((n) => n.name).filter((n) => !linked.has(n))).toEqual([]);
    }
  });

  it('no file in the example holds a secret-looking value', async () => {
    const dir = join(dirname(WORKFLOW_FILE), '..');
    const files = [
      'workflows/triage.json',
      'workflows/error-handler.json',
      'switchboard.read.example.json',
      'switchboard.write.example.json',
    ];
    for (const f of files) {
      const text = await readFile(join(dir, f), 'utf8');
      expect(text, f).not.toMatch(/sha256:[0-9a-f]{16}/i);
      expect(text, f).not.toMatch(/sk-ant-/i);
      expect(text, f).not.toMatch(/Bearer\s+[A-Za-z0-9._~+/-]{16}/);
      expect(text, f).not.toMatch(/"(instanceId|versionId|token|apiKey|clientSecret)"\s*:/i);
      // Secrets in the config templates are references only.
      expect(text, f).not.toMatch(/"(username|password)"\s*:\s*"(?!env:|keychain:)/);
    }
  });

  it('uses the write endpoint in one node only, to add the work note', () => {
    const byUrl = (url: string) =>
      workflow.nodes.filter((n) => n.parameters['endpointUrl'] === url).map((n) => n.name);
    expect(byUrl('http://host.docker.internal:8765/mcp')).toEqual([
      'Poll new incidents',
      'switchboard',
      'Read incident again',
    ]);
    expect(byUrl('http://host.docker.internal:8767/mcp')).toEqual(['Add work note']);
    expect(raw.match(/8767/g)).toHaveLength(1);
    expect(node('Add work note').parameters['tool']).toMatchObject({ value: 'incident_add_note' });
    expect(incidentAddNote.tier).toBe('write');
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

  it.each([
    ['triage', workflow],
    ['error handler', errorWorkflow],
  ])('%s connects only nodes that exist', (_name, file) => {
    const names = new Set(file.nodes.map((n) => n.name));
    expect(names.size).toBe(file.nodes.length);
    for (const [from, byType] of Object.entries(file.connections)) {
      expect(names).toContain(from);
      for (const output of Object.values(byType).flat(2)) expect(names).toContain(output.node);
    }
  });

  it('checks the breaker before polling and opens it from both failure paths', () => {
    expect(targets('Breaker table')).toEqual(['Drafted table']);
    expect(targets('Drafted table')).toEqual(['Breaker closed?']);
    expect(targets('Breaker closed?')).toEqual(['Poll new incidents']);
    expect(targets('Poll new incidents', 1)).toEqual(['Read poll error']);
    expect(targets('Poll sign-in failed?', 0)).toEqual(['Open circuit breaker']);
    expect(targets('Sign-in failed during triage?', 0)).toEqual(['Open circuit breaker']);
    expect(targets('Draft accepted?', 1)).toEqual(['Stop: draft rejected']);
  });

  it('drafts one incident per run and marks it before the model sees it', () => {
    expect(targets('List new incidents')).toEqual(['Not drafted yet']);
    expect(targets('Not drafted yet')).toEqual(['Take one incident']);
    expect(targets('Take one incident')).toEqual(['Mark as drafted']);
    expect(targets('Mark as drafted')).toEqual(['Draft triage note']);
    expect(node('Not drafted yet').parameters).toMatchObject({
      operation: 'rowNotExists',
      dataTableId: { value: 'switchboard_triage_drafted' },
      filters: { conditions: [{ keyName: 'sys_id', keyValue: '={{ $json.sys_id }}' }] },
    });
    expect(node('Take one incident').parameters).toMatchObject({ maxItems: 1, keep: 'firstItems' });
    expect(node('Mark as drafted').parameters).toMatchObject({
      operation: 'insert',
      dataTableId: { value: 'switchboard_triage_drafted' },
    });
    expect(workflow.nodes.map((n) => n.type)).not.toContain('n8n-nodes-base.removeDuplicates');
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
  const lookup = (name: string) => {
    expect(name).toBe('Take one incident');
    return { item: { json: { sys_id: 'abc', number: SUBJECT } } };
  };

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

// ---------------------------------------------------------------------------
// M32: approval, write-back and the error workflow

const SYS_ID = '0123456789abcdef0123456789abcdef';
const NUMBER = 'INC0000001';
const DRAFT = 'Summary [INC0000001]\nLikely cause: a <b>full</b> disk & a "stuck" job.';
const approval = {
  sys_id: SYS_ID,
  number: NUMBER,
  draft: DRAFT,
  formDescription: '…',
  approvalUrl: 'https://n8n.example/form-waiting/42?signature=x',
};

describe('approval and write-back wiring', () => {
  it('waits for a Basic-auth form with a time limit and one required decision', () => {
    const wait = node('Wait for approval');
    expect(wait.type).toBe('n8n-nodes-base.wait');
    expect(wait.typeVersion).toBe(1.1); // validates the Basic-auth credential (n8n 2.49.8)
    expect(wait.parameters).toMatchObject({
      resume: 'form',
      incomingAuthentication: 'basicAuth',
      limitWaitTime: true,
      limitType: 'afterTimeInterval',
      resumeAmount: 24,
      resumeUnit: 'hours',
    });
    expect(wait.parameters['formFields']).toEqual({
      values: [
        {
          fieldLabel: 'Decision',
          fieldType: 'dropdown',
          fieldOptions: { values: [{ option: 'Reject' }, { option: 'Approve' }] },
          requiredField: true,
        },
      ],
    });
  });

  it('gives the waiting item no Decision field, so a timeout cannot read as an answer', () => {
    const columns = (node('Drafted table').parameters['columns'] as { column: { name: string }[] })
      .column;
    expect(columns.map((c) => c.name)).toEqual(['sys_id', 'number', 'approval_url']);
    expect(targets('Record approval link')).toEqual(['Wait for approval']);
  });

  it('reaches the write only through an approval and the checks after it', () => {
    expect(targets('Draft accepted?', 0)).toEqual(['Prepare approval']);
    expect(targets('Prepare approval')).toEqual(['Record approval link']);
    expect(targets('Wait for approval')).toEqual(['Read decision']);
    expect(targets('Read decision')).toEqual(['Approved?']);
    expect(targets('Approved?', 0)).toEqual(['Read incident again']);
    expect(targets('Approved?', 1)).toEqual(['End: not approved']);
    expect(targets('End: not approved')).toEqual([]);
    expect(sources('Read incident again')).toEqual(['Approved?']);
    expect(sources('Check write target')).toEqual(['Read incident again']);
    expect(sources('Add work note')).toEqual(['Check write target']);
    expect(targets('Add work note')).toEqual(['Check write result']);
    expect(targets('Check write result')).toEqual(['Note written']);
  });

  it('writes once, without retries, and lets every write-path failure stop the run', () => {
    for (const name of ['Read incident again', 'Check write target', 'Add work note']) {
      expect(node(name).onError).toBeUndefined();
      expect(node(name).retryOnFail).toBeUndefined();
    }
    const write = node('Add work note');
    expect(write.typeVersion).toBe(1.1); // throws on a tool error from 1.1 (n8n 2.49.8)
    expect(write.executeOnce).toBe(true);
    // Longer than switchboard's default write timeout (60 s), so its TIMEOUT_UNKNOWN_OUTCOME
    // arrives before n8n gives up on the call.
    expect((write.parameters['options'] as Json)['timeout']).toBe(90_000);
  });

  it('sends the stored draft, unchanged, with arguments the tool accepts', async () => {
    const args = JSON.parse(
      (await expression('Add work note', 'jsonInput'))(
        ran({ 'Prepare approval': approval }),
      ) as string,
    ) as Json;
    expect(args).toEqual({ id: SYS_ID, kind: 'work_note', text: DRAFT });
    expect(incidentAddNote.inputSchema.strict().safeParse(args).success).toBe(true);
    expect(node('Add work note').parameters['jsonInput']).not.toContain('$json');
  });

  it('reads the approved incident again, with its journal, before writing', async () => {
    const args = JSON.parse(
      (await expression('Read incident again', 'jsonInput'))(
        ran({ 'Prepare approval': approval }),
      ) as string,
    ) as Json;
    expect(args).toEqual({ id: SYS_ID });
    expect(incidentGet.inputSchema.strict().safeParse(args).success).toBe(true);
  });

  it('shows the stored text on the form', async () => {
    const lookup = ran({ 'Prepare approval': approval });
    expect((await expression('Wait for approval', 'formDescription'))(lookup)).toBe('…');
    expect((await expression('Wait for approval', 'formTitle'))(lookup)).toBe(
      `Triage note for ${NUMBER}`,
    );
  });

  it('records the approval link on the incident’s drafted row', async () => {
    expect(node('Record approval link').parameters).toMatchObject({
      operation: 'update',
      dataTableId: { value: 'switchboard_triage_drafted' },
      filters: { conditions: [{ keyName: 'sys_id', keyValue: '={{ $json.sys_id }}' }] },
      columns: { value: { approval_url: '={{ $json.approvalUrl }}' } },
    });
  });
});

describe('Prepare approval', () => {
  const accepted = { sys_id: SYS_ID, number: NUMBER, accepted: true, draft: `  ${DRAFT}\n` };
  const execution = { resumeFormUrl: approval.approvalUrl };

  async function prepare(...list: Json[]): Promise<Json> {
    const run = await load('Prepare approval');
    const out = (await run(items(...list), {}, undefined, execution)) as Array<{ json: Json }>;
    expect(out).toHaveLength(1);
    return out[0]?.json ?? {};
  }

  it('stores the trimmed draft and the form link, and shows the draft as plain text', async () => {
    const out = await prepare(accepted);
    expect(out).toMatchObject({
      sys_id: SYS_ID,
      number: NUMBER,
      draft: DRAFT,
      approvalUrl: approval.approvalUrl,
    });
    const shown = String(out['formDescription']);
    expect(shown).toContain(
      'Summary [INC0000001]<br>Likely cause: a &lt;b&gt;full&lt;/b&gt; disk &amp; a &quot;stuck&quot; job.',
    );
    expect(shown).toContain(`to ${NUMBER} as a work note, once`);
  });

  it('cannot put a link, frame or escaped newline into the form', async () => {
    const out = await prepare({
      ...accepted,
      draft: `[${NUMBER}] <a href="https://x.example">x</a><iframe src="y"></iframe> a\\nb`,
    });
    const shown = String(out['formDescription']);
    expect(shown).not.toMatch(/<(a|iframe)\b/);
    expect(shown).toContain('a&#92;nb');
  });

  it.each([
    ['no draft', [] as Json[], 'got 0'],
    ['two drafts', [accepted, accepted], 'got 2'],
    ['a rejected draft', [{ ...accepted, accepted: false }], 'not an accepted one'],
    ['an empty draft', [{ ...accepted, draft: '  ' }], 'not an accepted one'],
    ['a bad sys_id', [{ ...accepted, sys_id: 'INC0000001' }], 'no valid sys_id'],
    ['a long draft', [{ ...accepted, draft: 'x'.repeat(4001) }], '4001 characters'],
  ])('refuses %s', async (_what, list, message) => {
    const run = await load('Prepare approval');
    await expect(run(items(...list), {}, undefined, execution)).rejects.toThrow(
      /^Error WRITE_REFUSED: .*Nothing was sent for approval\.$/,
    );
    await expect(run(items(...list), {}, undefined, execution)).rejects.toThrow(message);
  });
});

describe('Read decision', () => {
  const lookup = ran({ 'Prepare approval': approval });
  const submitted = { submittedAt: '2026-11-29T10:00:00.000+00:00', formMode: 'production' };

  async function decide(...list: Json[]): Promise<Json> {
    const run = await load('Read decision');
    const out = (await run(items(...list), {}, lookup)) as Array<{ json: Json }>;
    return out[0]?.json ?? {};
  }

  it('approves only one submission whose decision is exactly "Approve"', async () => {
    expect(await decide({ Decision: 'Approve', ...submitted })).toEqual({
      sys_id: SYS_ID,
      number: NUMBER,
      approved: true,
      decision: 'Approve',
      reason: '',
    });
  });

  it.each([
    ['a rejection', [{ Decision: 'Reject', ...submitted }], 'the decision was "Reject"'],
    ['another spelling', [{ Decision: 'approve', ...submitted }], 'the decision was "approve"'],
    ['a non-string answer', [{ Decision: ['Approve'], ...submitted }], 'no decision'],
    [
      'a timeout (the waiting row passes through)',
      [{ id: 1, sys_id: SYS_ID, number: NUMBER, approval_url: approval.approvalUrl }],
      'no decision within the time limit',
    ],
    ['a decision without a submission time', [{ Decision: 'Approve' }], 'no decision'],
    [
      'two submissions',
      [
        { Decision: 'Approve', ...submitted },
        { Decision: 'Approve', ...submitted },
      ],
      'got 2',
    ],
    ['nothing', [], 'got 0'],
  ])('does not approve %s', async (_what, list, reason) => {
    const out = await decide(...list);
    expect(out).toMatchObject({ approved: false, sys_id: SYS_ID });
    expect(out['reason']).toContain(reason);
  });
});

describe('Check write target', () => {
  const lookup = ran({ 'Prepare approval': approval });
  const result = (record: Json, entries: Json[] = []) =>
    firstItem({
      structuredContent: {
        table: 'incident',
        sysId: SYS_ID,
        record: { number: NUMBER, short_description: '[switchboard-verify] n8n: disk', ...record },
        journal: { count: entries.length, entries },
      },
    });

  it('passes the approved test incident', async () => {
    const run = await load('Check write target');
    const other = { type: 'work_notes', value: 'An older note' };
    expect(await run(result({}, [other]), {}, lookup)).toEqual([
      { json: { sys_id: SYS_ID, number: NUMBER } },
    ]);
  });

  it.each([
    ['no record', firstItem({ structuredContent: { sysId: SYS_ID } }), 'returned no record'],
    ['a connection error item', firstItem({ error: { message: 'fetch failed' } }), 'no record'],
    [
      'another record',
      firstItem({
        structuredContent: { sysId: 'f'.repeat(32), record: { number: NUMBER } },
      }),
      'another record',
    ],
    ['a changed number', result({ number: 'INC0000002' }), 'number changed'],
    ['a real incident', result({ short_description: 'Disk full' }), 'not a test incident'],
    [
      'a display-value prefix check',
      result({ short_description: { value: 'Disk', display_value: '[switchboard-verify] x' } }),
      'not a test incident',
    ],
    [
      'an incident that already has the note',
      result({}, [{ type: 'work_notes', value: DRAFT.replace(/\n/g, '\r\n  ') }]),
      'already has this work note',
    ],
  ])('refuses %s', async (_what, input, message) => {
    const run = await load('Check write target');
    const call = run(input, {}, lookup);
    await expect(call).rejects.toThrow(/^Error WRITE_REFUSED: /);
    await expect(run(input, {}, lookup)).rejects.toThrow(message);
    await expect(run(input, {}, lookup)).rejects.toThrow(`No work note was written to ${NUMBER}.`);
  });

  it('does not mistake the same text as a comment for the work note', async () => {
    const run = await load('Check write target');
    const comment = { type: 'comments', value: DRAFT };
    await expect(run(result({}, [comment]), {}, lookup)).resolves.toHaveLength(1);
  });
});

describe('Check write result', () => {
  const lookup = ran({ 'Prepare approval': approval });
  const result = (data: Json) => firstItem({ structuredContent: data });

  it('confirms the work note switchboard reports for this incident', async () => {
    const run = await load('Check write result');
    const out = await run(
      result({ table: 'incident', noteAdded: 'work_note', record: { sys_id: SYS_ID } }),
      {},
      lookup,
    );
    expect(out).toEqual([{ json: { sys_id: SYS_ID, number: NUMBER, written: true } }]);
  });

  it.each([
    ['a comment', result({ table: 'incident', noteAdded: 'comment', record: { sys_id: SYS_ID } })],
    [
      'another record',
      result({ table: 'incident', noteAdded: 'work_note', record: { sys_id: 'x' } }),
    ],
    ['another table', result({ table: 'problem', noteAdded: 'work_note' })],
    ['no result', firstItem({})],
  ])('does not confirm %s', async (_what, input) => {
    const run = await load('Check write result');
    await expect(run(input, {}, lookup)).rejects.toThrow(
      `Error WRITE_UNCONFIRMED: switchboard did not confirm the work note on ${NUMBER}. Check its work notes`,
    );
  });
});

describe('error workflow', () => {
  it('is the triage workflow’s error workflow and has none of its own', () => {
    expect(workflow.settings['errorWorkflow']).toBe(errorWorkflow.id);
    expect(errorWorkflow.settings['errorWorkflow']).toBeUndefined();
    expect(errorWorkflow.nodes.map((n) => n.type)).toEqual([
      'n8n-nodes-base.errorTrigger',
      'n8n-nodes-base.dataTable',
      'n8n-nodes-base.code',
      'n8n-nodes-base.dataTable',
    ]);
    expect(targets('Error Trigger', 0, errorWorkflow)).toEqual(['Errors table']);
    expect(targets('Errors table', 0, errorWorkflow)).toEqual(['Describe failure']);
    expect(targets('Describe failure', 0, errorWorkflow)).toEqual(['Record failure']);
  });

  it('names write steps that exist in the triage workflow', () => {
    const code = node('Describe failure', errorWorkflow).parameters['jsCode'] as string;
    const list = /WRITE_STEPS = (\[[^\]]*\])/.exec(code)?.[1];
    const steps = JSON.parse(String(list).replace(/'/g, '"')) as string[];
    expect(steps).toEqual(['Add work note', 'Check write result']);
    for (const step of steps) expect(() => node(step)).not.toThrow();
  });

  /** The Error Trigger's item, as n8n 2.49.8 builds it for a failed published execution. */
  const failure = (lastNodeExecuted: string, error: Json) => ({
    execution: {
      id: '231',
      url: 'http://localhost:5678/workflow/swbTriage0000001/executions/231',
      error,
      lastNodeExecuted,
      mode: 'trigger',
    },
    workflow: { id: 'swbTriage0000001', name: 'switchboard incident triage' },
  });

  async function describeFailure(item: Json): Promise<Json> {
    const run = await load('Describe failure', errorWorkflow);
    const out = (await run(undefined, {}, ran({ 'Error Trigger': item }))) as Array<{ json: Json }>;
    return out[0]?.json ?? {};
  }

  it('says to check the incident after an unknown write outcome', async () => {
    // MCP Client 1.1 puts the tool's text in the description and the cause, not the message.
    const out = await describeFailure(
      failure('Add work note', {
        message: 'MCP server returned an error for tool "incident_add_note"',
        description:
          'Error TIMEOUT_UNKNOWN_OUTCOME: The write may have happened.\n\nCheck the tool parameters…',
        cause: { name: 'OperationalError', message: 'Error TIMEOUT_UNKNOWN_OUTCOME: The write…' },
      }),
    );
    expect(out).toMatchObject({
      workflow: 'switchboard incident triage (swbTriage0000001)',
      execution_id: '231',
      execution_url: 'http://localhost:5678/workflow/swbTriage0000001/executions/231',
      node: 'Add work note',
      error_code: 'TIMEOUT_UNKNOWN_OUTCOME',
      message: 'MCP server returned an error for tool "incident_add_note"',
    });
    expect(out['advice']).toContain('may or may not have been written');
    expect(out['advice']).toContain('before you run it again');
  });

  it('treats any failure at the write step as an unknown outcome', async () => {
    const out = await describeFailure(
      failure('Add work note', { message: 'Could not connect to your MCP server' }),
    );
    expect(out).toMatchObject({ error_code: '', node: 'Add work note' });
    expect(out['advice']).toContain('may or may not have been written');
  });

  it.each([
    [
      'Check write target',
      'Error WRITE_REFUSED: it is not a test incident. No work note was written to INC0000001. [line 12]',
      'WRITE_REFUSED',
      'no work note was written',
    ],
    [
      'Stop: poll failed',
      'Polling failed: Error AUTH_FAILED: bad sign-in',
      'AUTH_FAILED',
      'switchboard_triage_breaker',
    ],
    ['Wait for approval', 'Unauthorized', '', 'no work note was written'],
    ['', 'Out of memory', '', 'did not say which step failed'],
  ])('records a failure at %j', async (lastNode, message, code, advice) => {
    const out = await describeFailure(failure(lastNode, { message }));
    expect(out).toMatchObject({ node: lastNode, error_code: code });
    expect(out['advice']).toContain(advice);
  });

  it('prefers the node named in the error and copes with a missing error', async () => {
    const named = await describeFailure(
      failure('Check write result', { message: 'x', node: { name: 'Add work note' } }),
    );
    expect(named['node']).toBe('Add work note');
    const bare = await describeFailure({});
    expect(bare).toMatchObject({ workflow: ' ()', execution_id: '', message: 'unknown error' });
  });

  it('writes every described field to the errors table', async () => {
    const out = await describeFailure(failure('Poll new incidents', { message: 'x' }));
    const created = (
      node('Errors table', errorWorkflow).parameters['columns'] as { column: { name: string }[] }
    ).column.map((c) => c.name);
    const mapped = (node('Record failure', errorWorkflow).parameters['columns'] as { value: Json })
      .value;
    expect(created).toEqual(Object.keys(out));
    expect(mapped).toEqual(Object.fromEntries(created.map((c) => [c, `={{ $json.${c} }}`])));
  });
});
