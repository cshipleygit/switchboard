/**
 * The node must decide exactly as the "Check citations" Code node in the committed triage
 * workflow. That Code node's text is loaded as a module and run on the same synthetic steps.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { checkDraft } from '../nodes/SwitchboardCitationCheck/citations';
import { CASES, type Json, SUBJECT } from './fixtures';

const WORKFLOW = join(__dirname, '..', '..', 'examples', 'n8n-triage', 'workflows', 'triage.json');
type CodeNode = (input: unknown, json: Json, lookup: unknown) => Promise<{ json: Json }>;

let dir = '';
let codeNode: CodeNode;
const lookup = () => ({ item: { json: { sys_id: 'abc', number: SUBJECT } } });

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'swb-n8n-node-'));
  const workflow = JSON.parse(await readFile(WORKFLOW, 'utf8')) as {
    nodes: Array<{ name: string; parameters: Record<string, unknown> }>;
  };
  const code = workflow.nodes.find((n) => n.name === 'Check citations')?.parameters['jsCode'];
  if (typeof code !== 'string') throw new Error('no Check citations Code node');
  const file = join(dir, 'check-citations.mjs');
  await writeFile(file, `export default async function ($input, $json, $) {\n${code}\n}\n`);
  codeNode = ((await import(pathToFileURL(file).href)) as { default: CodeNode }).default;
});
afterAll(() => rm(dir, { recursive: true, force: true }));

describe('parity with the workflow Code node', () => {
  it.each(CASES)('%s', async (_name, output, intermediateSteps) => {
    const expected = (await codeNode(undefined, { output, intermediateSteps }, lookup)).json;
    const actual = checkDraft({ draft: output, intermediateSteps, subjectNumber: SUBJECT });
    for (const key of [
      'accepted',
      'authFailed',
      'reason',
      'citations',
      'unknown',
      'draft',
    ] as const) {
      expect(actual[key], key).toEqual(expected[key]);
    }
  });
});
