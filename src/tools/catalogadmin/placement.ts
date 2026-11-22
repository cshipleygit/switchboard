/**
 * Form placement (SPEC §8.16 "Placement"): pure functions, no network.
 *
 * The form is a tree: top-level nodes are variables or sections; a section holds two columns of
 * variable names (column 2 is used only by the split layout). Containers are written from the
 * tree: start, column 1, split (when needed), column 2, end. `order` numbers are switchboard's:
 * `assignOrders` keeps as many existing numbers as it can and renumbers only where needed, in
 * steps of 100.
 */

export interface FormEntry {
  readonly sysId: string;
  readonly name: string;
  readonly kind: 'var' | 'start' | 'split' | 'end';
  readonly order: number;
}

export interface SectionNode {
  readonly kind: 'section';
  readonly name: string;
  /** Existing container sys_ids (absent for a new section, or a missing split). */
  startId?: string;
  splitId?: string;
  endId?: string;
  endName?: string;
  splitName?: string;
  readonly columns: [string[], string[]];
}
export type FormNode = { readonly kind: 'var'; readonly name: string } | SectionNode;

export interface ParsedForm {
  readonly nodes: FormNode[];
  /** Containers that don't fit the shape (nested or unbalanced), by record name. */
  readonly opaque: string[];
  /**
   * Sections whose start has no end (what a build that stopped early leaves): they run to the
   * end of the form, and a build writes the missing end.
   */
  readonly unclosed: string[];
}

/** Reads the current form from its records, sorted by order. */
export function parseForm(entries: readonly FormEntry[]): ParsedForm {
  const sorted = [...entries].sort((a, b) =>
    a.order !== b.order ? a.order - b.order : a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );
  const nodes: FormNode[] = [];
  const opaque: string[] = [];
  let open: SectionNode | undefined;
  let column: 0 | 1 = 0;
  for (const e of sorted) {
    if (e.kind === 'var') {
      if (open === undefined) nodes.push({ kind: 'var', name: e.name });
      else open.columns[column].push(e.name);
    } else if (e.kind === 'start') {
      if (open !== undefined) {
        opaque.push(e.name);
        continue;
      }
      open = { kind: 'section', name: e.name, startId: e.sysId, columns: [[], []] };
      column = 0;
      nodes.push(open);
    } else if (e.kind === 'split') {
      if (open === undefined || open.splitId !== undefined) {
        opaque.push(e.name);
        continue;
      }
      open.splitId = e.sysId;
      open.splitName = e.name;
      column = 1;
    } else {
      if (open === undefined) {
        opaque.push(e.name);
        continue;
      }
      open.endId = e.sysId;
      open.endName = e.name;
      open = undefined;
    }
  }
  const unclosed = open === undefined ? [] : [open.name];
  return { nodes, opaque, unclosed };
}

/** Where a variable sits: its section (null = top level) and column (0 or 1). */
export interface Position {
  readonly section: string | null;
  readonly column: 0 | 1;
}

export class FormTree {
  readonly nodes: FormNode[];

  constructor(nodes: readonly FormNode[]) {
    this.nodes = nodes.map((n) =>
      n.kind === 'var' ? n : { ...n, columns: [[...n.columns[0]], [...n.columns[1]]] },
    );
  }

  section(name: string): SectionNode | undefined {
    return this.nodes.find((n): n is SectionNode => n.kind === 'section' && n.name === name);
  }

  hasVariable(name: string): boolean {
    return this.positionOf(name) !== undefined;
  }

  positionOf(name: string): Position | undefined {
    for (const n of this.nodes) {
      if (n.kind === 'var') {
        if (n.name === name) return { section: null, column: 0 };
      } else {
        if (n.columns[0].includes(name)) return { section: n.name, column: 0 };
        if (n.columns[1].includes(name)) return { section: n.name, column: 1 };
      }
    }
    return undefined;
  }

  removeVariable(name: string): void {
    const top = this.nodes.findIndex((n) => n.kind === 'var' && n.name === name);
    if (top >= 0) {
      this.nodes.splice(top, 1);
      return;
    }
    for (const n of this.nodes) {
      if (n.kind !== 'section') continue;
      for (const col of n.columns) {
        const i = col.indexOf(name);
        if (i >= 0) col.splice(i, 1);
      }
    }
  }

  /** Removes a section's containers; its variables move to the top level in its place. */
  dissolveSection(name: string): void {
    const i = this.nodes.findIndex((n) => n.kind === 'section' && n.name === name);
    if (i < 0) return;
    const s = this.nodes[i] as SectionNode;
    const members = [...s.columns[0], ...s.columns[1]].map((v): FormNode => ({
      kind: 'var',
      name: v,
    }));
    this.nodes.splice(i, 1, ...members);
  }

  addSection(name: string): void {
    if (this.section(name) === undefined) {
      this.nodes.push({ kind: 'section', name, columns: [[], []] });
    }
  }

  /** Index of the top-level node holding `name` (a top-level variable or a section member). */
  topIndexOf(name: string): number {
    return this.nodes.findIndex((n) =>
      n.kind === 'var'
        ? n.name === name
        : n.columns[0].includes(name) || n.columns[1].includes(name),
    );
  }

  sectionIndex(name: string): number {
    return this.nodes.findIndex((n) => n.kind === 'section' && n.name === name);
  }

  /** Moves a section node to just after top-level index `afterIndex` (−1: the very start). */
  moveSectionAfter(name: string, afterIndex: number): void {
    const from = this.sectionIndex(name);
    if (from < 0) return;
    const [node] = this.nodes.splice(from, 1);
    const target = from <= afterIndex ? afterIndex : afterIndex + 1;
    this.nodes.splice(target, 0, node as FormNode);
  }

  insertTop(index: number, name: string): void {
    this.nodes.splice(Math.max(0, Math.min(index, this.nodes.length)), 0, {
      kind: 'var',
      name,
    });
  }

  column(section: string, column: 0 | 1): string[] {
    const s = this.section(section);
    if (s === undefined) throw new Error(`no section ${section}`);
    return s.columns[column];
  }
}

export interface PlaceRequest {
  readonly name: string;
  /** Explicit section (null = top level); undefined = keep (existing) or join the neighbour. */
  readonly section?: string | null;
  /** Explicit column (0 or 1). */
  readonly column?: 0 | 1;
  readonly after?: string;
  readonly before?: string;
}

export interface PlacementProblem {
  readonly index: number;
  readonly field: string;
  readonly message: string;
}

/**
 * Places each requested variable in array order (SPEC §8.16 Placement, rule 2). Mutates `tree`.
 * `isSection` tells anchor names that are sections from variables. Returns the problems found.
 */
export function placeVariables(
  tree: FormTree,
  requests: readonly PlaceRequest[],
): PlacementProblem[] {
  const problems: PlacementProblem[] = [];
  let prev: string | undefined;
  requests.forEach((req, index) => {
    const fail = (field: string, message: string): void => {
      problems.push({ index, field, message });
    };
    const anchor = req.after ?? req.before;
    const anchorField = req.after !== undefined ? 'after' : 'before';
    const current = tree.positionOf(req.name);

    if (anchor !== undefined) {
      if (req.after !== undefined && req.before !== undefined) {
        fail('after', 'give after or before, not both');
        return;
      }
      if (anchor === req.name) {
        fail(anchorField, 'a variable cannot be placed next to itself');
        return;
      }
      const anchorSection = tree.section(anchor);
      if (anchorSection !== undefined) {
        if (req.section !== undefined && req.section !== null) {
          fail('section', 'a section anchor places the variable outside that section');
          return;
        }
        if (req.column !== undefined) {
          fail('column', 'a variable outside any section has no column');
          return;
        }
        tree.removeVariable(req.name);
        const i = tree.sectionIndex(anchor);
        tree.insertTop(req.after !== undefined ? i + 1 : i, req.name);
        prev = req.name;
        return;
      }
      const at = tree.positionOf(anchor);
      if (at === undefined) {
        fail(
          anchorField,
          `no variable or section named "${anchor}" (place it earlier in the list)`,
        );
        return;
      }
      if (req.section !== undefined && req.section !== at.section) {
        fail(
          'section',
          `after/before puts the variable in the anchor's section (${at.section ?? 'none'})`,
        );
        return;
      }
      if (req.column !== undefined && req.column !== at.column) {
        fail('column', "after/before puts the variable in the anchor's column");
        return;
      }
      tree.removeVariable(req.name);
      insertBeside(tree, anchor, req.name, req.after !== undefined);
      prev = req.name;
      return;
    }

    // No anchor: the target section and column.
    const prevPos = prev === undefined ? undefined : tree.positionOf(prev);
    const section =
      req.section !== undefined
        ? req.section
        : current !== undefined
          ? current.section
          : (prevPos?.section ?? null);
    if (section === null && req.column !== undefined) {
      fail('column', 'a variable outside any section has no column');
      return;
    }
    if (section !== null && tree.section(section) === undefined) {
      fail('section', `no section named "${section}" (list it in sections)`);
      return;
    }
    const column: 0 | 1 =
      req.column ??
      (current !== undefined && current.section === section
        ? current.column
        : prevPos !== undefined && prevPos.section === section
          ? prevPos.column
          : 0);

    if (prev === undefined || prevPos === undefined) {
      // The first unanchored variable keeps its place, or goes at the end of its group.
      if (current !== undefined && current.section === section && current.column === column) {
        prev = req.name;
        return;
      }
      tree.removeVariable(req.name);
      if (section === null) tree.insertTop(tree.nodes.length, req.name);
      else tree.column(section, column).push(req.name);
      prev = req.name;
      return;
    }

    tree.removeVariable(req.name);
    const p = prev;
    if (section === null) {
      const i = tree.topIndexOf(p);
      tree.insertTop(i + 1, req.name);
    } else if (section === prevPos.section) {
      const col = tree.column(section, column);
      if (column === prevPos.column) col.splice(col.indexOf(p) + 1, 0, req.name);
      else if (column > prevPos.column) col.unshift(req.name);
      else col.push(req.name);
    } else {
      // Entering another section: it follows the previous variable on the form.
      tree.moveSectionAfter(section, tree.topIndexOf(p));
      tree.column(section, column).unshift(req.name);
    }
    prev = req.name;
  });
  return problems;
}

function insertBeside(tree: FormTree, anchor: string, name: string, after: boolean): void {
  const at = tree.positionOf(anchor) as Position;
  if (at.section === null) {
    const i = tree.topIndexOf(anchor);
    tree.insertTop(after ? i + 1 : i, name);
    return;
  }
  const col = tree.column(at.section, at.column);
  const i = col.indexOf(anchor);
  col.splice(after ? i + 1 : i, 0, name);
}

/** One record of the flattened form. `key` is the variable or container name. */
export interface FlatEntry {
  readonly key: string;
  readonly kind: 'var' | 'start' | 'split' | 'end';
  /** The section a container belongs to. */
  readonly section?: string;
  /** Existing sys_id, when the record exists. */
  readonly sysId?: string;
}

/**
 * The form in record order. `wantsSplit(section)` says whether a section's final layout is the
 * split one; a split is written only when column 2 holds variables (or one already exists).
 */
export function flatten(
  tree: FormTree,
  names: { readonly split: (s: string) => string; readonly end: (s: string) => string },
): FlatEntry[] {
  const out: FlatEntry[] = [];
  for (const n of tree.nodes) {
    if (n.kind === 'var') {
      out.push({ key: n.name, kind: 'var' });
      continue;
    }
    out.push({ key: n.name, kind: 'start', section: n.name, ...idOf(n.startId) });
    for (const v of n.columns[0]) out.push({ key: v, kind: 'var' });
    if (n.splitId !== undefined || n.columns[1].length > 0) {
      out.push({
        key: n.splitName ?? names.split(n.name),
        kind: 'split',
        section: n.name,
        ...idOf(n.splitId),
      });
    }
    for (const v of n.columns[1]) out.push({ key: v, kind: 'var' });
    out.push({
      key: n.endName ?? names.end(n.name),
      kind: 'end',
      section: n.name,
      ...idOf(n.endId),
    });
  }
  return out;
}

const idOf = (id: string | undefined): { sysId?: string } =>
  id === undefined ? {} : { sysId: id };

export const ORDER_STEP = 100;

/**
 * Order numbers for a sequence (SPEC §8.16 Placement, rule 4). `current[i]` is the existing
 * order of entry i (undefined when new). Keeps the longest strictly increasing run of existing
 * numbers, fits the others between them in steps of 100 (smaller steps when there is no room),
 * and widens a gap into its neighbours only when it can't fit. Returns the order of every entry.
 */
export function assignOrders(current: ReadonlyArray<number | undefined>): number[] {
  const n = current.length;
  const fixed = new Array<boolean>(n).fill(false);
  for (const i of longestIncreasing(current)) fixed[i] = true;
  const out = current.map((v) => v ?? 0);

  let i = 0;
  while (i < n) {
    if (fixed[i]) {
      i++;
      continue;
    }
    const start = i;
    let end = i; // exclusive end of the run of unfixed entries
    while (end < n && !fixed[end]) end++;
    for (;;) {
      const lo = start > 0 ? out[start - 1] : undefined;
      const hi = end < n ? out[end] : undefined;
      const k = end - start;
      const fit = fitRun(lo, hi, k);
      if (fit !== undefined) {
        fit.forEach((v, j) => (out[start + j] = v));
        break;
      }
      // No room: release the next fixed entry into the run and its unfixed followers.
      fixed[end] = false;
      end++;
      while (end < n && !fixed[end]) end++;
    }
    i = end;
  }
  return out;
}

function fitRun(lo: number | undefined, hi: number | undefined, k: number): number[] | undefined {
  const range = (from: number, step: number) =>
    Array.from({ length: k }, (_, j) => from + step * (j + 1));
  if (hi === undefined) return range(lo ?? 0, ORDER_STEP);
  const base = lo ?? 0;
  if (lo === undefined && hi - ORDER_STEP * k > 0) {
    return range(hi - ORDER_STEP * (k + 1), ORDER_STEP);
  }
  if (base + ORDER_STEP * k < hi) return range(base, ORDER_STEP);
  const step = Math.floor((hi - base) / (k + 1));
  return step >= 1 ? range(base, step) : undefined;
}

/** Indices of a longest strictly increasing subsequence of the defined values. */
function longestIncreasing(values: ReadonlyArray<number | undefined>): number[] {
  const tails: number[] = []; // index of the smallest tail for each length
  const parent = new Array<number>(values.length).fill(-1);
  values.forEach((v, i) => {
    if (v === undefined) return;
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if ((values[tails[mid] as number] as number) < v) lo = mid + 1;
      else hi = mid;
    }
    if (lo > 0) parent[i] = tails[lo - 1] as number;
    tails[lo] = i;
  });
  const out: number[] = [];
  let k = tails.length > 0 ? (tails[tails.length - 1] as number) : -1;
  while (k >= 0) {
    out.push(k);
    k = parent[k] as number;
  }
  return out.reverse();
}
