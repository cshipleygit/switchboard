import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { formattedToolsDoc, renderToolsDoc, typeLabel } from '../../../scripts/docs-tools.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';

describe('docs/tools.md generator', () => {
  it('has one section per registered tool (117)', () => {
    const doc = renderToolsDoc();
    const sections = [...doc.matchAll(/^### `([a-z0-9_]+)`$/gm)].map((m) => m[1]);
    expect(ALL_TOOLS).toHaveLength(117);
    expect(sections).toHaveLength(ALL_TOOLS.length);
    expect(new Set(sections)).toEqual(new Set(ALL_TOOLS.map((t) => t.name)));
  });

  it('shows every input of every tool, with its description', () => {
    const doc = renderToolsDoc();
    for (const tool of ALL_TOOLS) {
      for (const key of Object.keys(tool.inputSchema.shape)) {
        expect(doc, `${tool.name}.${key}`).toContain(`| \`${key}\` |`);
      }
    }
  });

  it('matches the committed docs/tools.md (run `npm run docs:tools` after changing a tool)', async () => {
    const committed = readFileSync(new URL('../../../docs/tools.md', import.meta.url), 'utf8');
    expect(committed.replace(/\r\n/g, '\n')).toBe(await formattedToolsDoc());
  });

  it('labels input types', () => {
    expect(typeLabel({ type: 'string' })).toBe('string');
    expect(typeLabel({ type: 'array', items: { type: 'integer' } })).toBe('integer[]');
    expect(typeLabel({ enum: ['a', 'b'] })).toBe('"a", "b"');
    expect(typeLabel({ anyOf: [{ type: 'string' }, { type: 'null' }] })).toBe('string');
    expect(typeLabel({ anyOf: [{ type: 'string' }, { type: 'number' }] })).toBe('string or number');
    expect(typeLabel({})).toBe('any');
  });
});
