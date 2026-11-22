/** Form placement and order numbers (SPEC §8.16 Placement). Pure functions. */
import { describe, expect, it } from 'vitest';
import {
  FormTree,
  assignOrders,
  flatten,
  parseForm,
  placeVariables,
  type FormEntry,
} from '../../../../src/tools/catalogadmin/placement.js';

const names = { split: (s: string) => `${s}_split`, end: (s: string) => `${s}_end` };
const keys = (tree: FormTree): string[] => flatten(tree, names).map((e) => e.key);

let n = 0;
const entry = (name: string, kind: FormEntry['kind'], order: number): FormEntry => ({
  sysId: (++n).toString(16).padStart(32, '0'),
  name,
  kind,
  order,
});

describe('parseForm', () => {
  it('rebuilds sections and columns from the containers', () => {
    const parsed = parseForm([
      entry('intro', 'var', 10),
      entry('s', 'start', 20),
      entry('a', 'var', 30),
      entry('s_split', 'split', 40),
      entry('b', 'var', 50),
      entry('s_end', 'end', 60),
      entry('outro', 'var', 70),
    ]);
    expect(parsed.opaque).toEqual([]);
    expect(parsed.nodes).toMatchObject([
      { kind: 'var', name: 'intro' },
      { kind: 'section', name: 's', columns: [['a'], ['b']], endName: 's_end' },
      { kind: 'var', name: 'outro' },
    ]);
  });

  it('marks nested and stray containers, and keeps an unclosed section open to the end', () => {
    const parsed = parseForm([
      entry('s', 'start', 1),
      entry('inner', 'start', 2),
      entry('a', 'var', 3),
      entry('s_end', 'end', 4),
      entry('stray', 'end', 5),
      entry('t', 'start', 6),
      entry('b', 'var', 7),
    ]);
    expect(parsed.opaque).toEqual(['inner', 'stray']);
    expect(parsed.unclosed).toEqual(['t']);
    const tree = new FormTree(parsed.nodes);
    expect(keys(tree)).toEqual(['s', 'a', 's_end', 't', 'b', 't_end']);
  });
});

describe('placeVariables', () => {
  it('lays out a full sheet on an empty form in sheet order', () => {
    const tree = new FormTree([]);
    tree.addSection('one');
    tree.addSection('two');
    const problems = placeVariables(tree, [
      { name: 'top', section: null },
      { name: 'a', section: 'one' },
      { name: 'b' },
      { name: 'c', section: 'two' },
      { name: 'd', column: 1 },
      { name: 'last', section: null },
    ]);
    expect(problems).toEqual([]);
    expect(keys(tree)).toEqual([
      'top',
      'one',
      'a',
      'b',
      'one_end',
      'two',
      'c',
      'two_split',
      'd',
      'two_end',
      'last',
    ]);
  });

  it('moves a later section in front when the sheet lists it first', () => {
    const tree = new FormTree(
      parseForm([entry('old', 'start', 1), entry('x', 'var', 2), entry('old_end', 'end', 3)]).nodes,
    );
    tree.addSection('new');
    placeVariables(tree, [
      { name: 'n1', section: 'new' },
      { name: 'x', section: 'old' },
    ]);
    // n1 keeps the new section where it was added (the first variable keeps its group's end),
    // then x pulls 'old' after it.
    expect(keys(tree)).toEqual(['new', 'n1', 'new_end', 'old', 'x', 'old_end']);
  });

  it('places next to a variable (joining its section) or a section (outside it)', () => {
    const tree = new FormTree(
      parseForm([
        entry('s', 'start', 1),
        entry('a', 'var', 2),
        entry('b', 'var', 3),
        entry('s_end', 'end', 4),
      ]).nodes,
    );
    expect(placeVariables(tree, [{ name: 'mid', after: 'a' }])).toEqual([]);
    expect(placeVariables(tree, [{ name: 'pre', before: 's' }])).toEqual([]);
    expect(placeVariables(tree, [{ name: 'post', after: 's' }])).toEqual([]);
    expect(keys(tree)).toEqual(['pre', 's', 'a', 'mid', 'b', 's_end', 'post']);
  });

  it('keeps an existing first variable in place and follows array order after it', () => {
    const tree = new FormTree(
      parseForm([entry('a', 'var', 1), entry('b', 'var', 2), entry('c', 'var', 3)]).nodes,
    );
    placeVariables(tree, [{ name: 'b' }, { name: 'a' }]);
    expect(keys(tree)).toEqual(['b', 'a', 'c']);
  });

  it('reports bad anchors, conflicts and unknown sections', () => {
    const tree = new FormTree(parseForm([entry('a', 'var', 1)]).nodes);
    tree.addSection('s');
    const problems = placeVariables(tree, [
      { name: 'x', after: 'ghost' },
      { name: 'y', after: 'a', before: 'a' },
      { name: 'z', after: 'z' },
      { name: 'w', section: 's', after: 'a' },
      { name: 'v', section: 'nowhere' },
      { name: 'u', section: null, column: 1 },
      { name: 't', after: 's', section: 's' },
    ]);
    expect(problems.map((p) => `${p.index}:${p.field}`)).toEqual([
      '0:after',
      '1:after',
      '2:after',
      '3:section',
      '4:section',
      '5:column',
      '6:section',
    ]);
  });
});

describe('assignOrders', () => {
  it('numbers a new form in steps of 100', () => {
    expect(assignOrders([undefined, undefined, undefined])).toEqual([100, 200, 300]);
  });

  it('keeps every existing number that is already in order', () => {
    expect(assignOrders([5, 20, 21, 22])).toEqual([5, 20, 21, 22]);
  });

  it('fits a new entry between neighbours in steps of 100 when there is room', () => {
    expect(assignOrders([100, undefined, 500])).toEqual([100, 200, 500]);
    expect(assignOrders([100, undefined, 150])).toEqual([100, 125, 150]);
  });

  it('widens into the next neighbour only when the gap is too small', () => {
    expect(assignOrders([100, 101, undefined, 102, 900])).toEqual([100, 101, 201, 301, 900]);
  });

  it('renumbers entries that are out of order, keeping the longest ordered run', () => {
    expect(assignOrders([300, 100, 200])).toEqual([50, 100, 200]);
  });

  it('places new entries before the first fixed one', () => {
    expect(assignOrders([undefined, undefined, 1000])).toEqual([800, 900, 1000]);
    expect(assignOrders([undefined, 2])).toEqual([1, 2]);
  });
});
