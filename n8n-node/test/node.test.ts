import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NodeOperationError, type IExecuteFunctions, type INodeExecutionData } from 'n8n-workflow';
import { describe, expect, it } from 'vitest';

import {
  ACCEPTED,
  REJECTED,
  SIGN_IN_FAILED,
  SwitchboardCitationCheck,
} from '../nodes/SwitchboardCitationCheck/SwitchboardCitationCheck.node';
import { authError, read, search, SUBJECT } from './fixtures';

type Params = Record<string, unknown>;

/** A stand-in for n8n's execution context: one parameter set per input item. */
function context(perItem: Params[], continueOnFail = false): IExecuteFunctions {
  return {
    getInputData: (): INodeExecutionData[] => perItem.map(() => ({ json: {} })),
    getNodeParameter: (name: string, i: number, fallback?: unknown) =>
      perItem[i]?.[name] ?? fallback,
    continueOnFail: () => continueOnFail,
    getNode: () => ({
      id: '1',
      name: 'Switchboard Citation Check',
      type: 'x',
      typeVersion: 1,
      position: [0, 0],
      parameters: {},
    }),
  } as unknown as IExecuteFunctions;
}
const run = (perItem: Params[], continueOnFail = false) =>
  new SwitchboardCitationCheck().execute.call(context(perItem, continueOnFail));
const item = (draft: unknown, intermediateSteps: unknown, extra: Params = {}): Params => ({
  subjectNumber: SUBJECT,
  subjectSysId: 'a'.repeat(32),
  draft,
  intermediateSteps,
  options: {},
  ...extra,
});

describe('Switchboard Citation Check node', () => {
  it('sends each item to Accepted, Rejected or Sign-in Failed', async () => {
    const out = await run([
      item(`[${SUBJECT}] [INC0000002]`, [read, search]),
      item(`[${SUBJECT}] [INC0000099]`, [read]),
      item(`[${SUBJECT}]`, [read, authError]),
    ]);
    expect(out.map((o) => o.length)).toEqual([1, 1, 1]);
    expect(out[ACCEPTED]?.[0]).toEqual({
      json: {
        sys_id: 'a'.repeat(32),
        number: SUBJECT,
        accepted: true,
        authFailed: false,
        reason: '',
        citations: [SUBJECT, 'INC0000002'],
        unknown: [],
        draft: `[${SUBJECT}] [INC0000002]`,
      },
      pairedItem: { item: 0 },
    });
    expect(out[REJECTED]?.[0]?.json).toMatchObject({ accepted: false, unknown: ['INC0000099'] });
    expect(out[REJECTED]?.[0]?.pairedItem).toEqual({ item: 1 });
    expect(out[SIGN_IN_FAILED]?.[0]?.json).toMatchObject({ authFailed: true });
  });

  it('applies the options', async () => {
    const out = await run([
      item('Nothing cited.', [], {
        options: { requireSubjectRead: false, requireCitation: false },
      }),
    ]);
    expect(out[ACCEPTED]).toHaveLength(1);
  });

  it('stops with a node error on bad settings', async () => {
    await expect(
      run([item('x', [read], { options: { citationPattern: '(' } })]),
    ).rejects.toBeInstanceOf(NodeOperationError);
    await expect(run([item('x', [read], { subjectNumber: '' })])).rejects.toThrow(
      /record number is empty/,
    );
  });

  it('with Continue On Fail, routes a failed item to Rejected with the error', async () => {
    const out = await run(
      [item('x', [read], { subjectNumber: '' }), item(`[${SUBJECT}]`, [read])],
      true,
    );
    expect(out[REJECTED]?.[0]?.json['error']).toMatch(/record number is empty/);
    expect(out[ACCEPTED]).toHaveLength(1);
  });

  it('declares three named outputs and a usable description', () => {
    const { description } = new SwitchboardCitationCheck();
    expect(description.outputs).toHaveLength(3);
    expect(description.outputNames).toEqual(['Accepted', 'Rejected', 'Sign-in Failed']);
    expect(description.name).toBe('switchboardCitationCheck');
    const names = description.properties.map((p) => p.name);
    expect(names).toEqual([
      'notice',
      'subjectNumber',
      'subjectSysId',
      'draft',
      'intermediateSteps',
      'options',
    ]);
  });

  it('is listed in package.json where the build puts it', () => {
    const pkg = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf8')) as {
      name: string;
      private: boolean;
      keywords: string[];
      n8n: { nodes: string[] };
    };
    expect(pkg.private).toBe(true); // not to be published by accident
    expect(pkg.keywords).toContain('n8n-community-node-package');
    expect(pkg.n8n.nodes).toEqual([
      'dist/nodes/SwitchboardCitationCheck/SwitchboardCitationCheck.node.js',
    ]);
  });
});
