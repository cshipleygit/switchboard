/**
 * An in-memory Table API for the catalog authoring tests (M28): GET with a small encoded-query
 * evaluator (`=`, `!=`, `IN`, `LIKE`, `STARTSWITH`, `ISNOTEMPTY`, `ISEMPTY`, `^OR`, `ORDERBY`),
 * dot-walked `sysparm_fields` through a few known references, POST, PATCH and DELETE. All data
 * is synthetic.
 */
import type { SeenRequest, WriteEnv, WriteReply } from './generic-write.js';
import { reply } from './generic-write.js';

export type Row = Record<string, string>;

/** Reference field → target table, for dot-walked fields. */
const REFS: Record<string, string> = {
  sc_category: 'sc_category',
  user_criteria: 'user_criteria',
  variable_set: 'item_option_new_set',
  question: 'item_option_new',
  ui_policy: 'catalog_ui_policy',
};

export class TableStore {
  readonly tables = new Map<string, Row[]>();
  #next = 0x100;
  readonly #refs: Record<string, string>;
  /** `refs` adds reference fields (field → table) for dot-walked fields, e.g. for ATF tests. */
  /**  adds reference fields (field → table) for dot-walked fields, e.g. for ATF tests. */
  constructor(seed: Record<string, Row[]> = {}, refs: Record<string, string> = {}) {
    this.#refs = { ...REFS, ...refs };
    for (const [t, rows] of Object.entries(seed))
      this.tables.set(
        t,
        rows.map((r) => ({ ...r })),
      );
  }

  rows(table: string): Row[] {
    let list = this.tables.get(table);
    if (list === undefined) {
      list = [];
      this.tables.set(table, list);
    }
    return list;
  }

  newId(): string {
    this.#next++;
    return this.#next.toString(16).padStart(32, 'c');
  }

  insert(table: string, row: Row): Row {
    const r = { sys_id: row['sys_id'] ?? this.newId(), sys_class_name: table, ...row };
    this.rows(table).push(r);
    return r;
  }

  find(table: string, query: string): Row[] {
    const { groups, orderBy } = parse(query);
    let out = this.rows(table).filter((r) =>
      groups.every((ors) => ors.some((c) => matches(this, table, r, c))),
    );
    for (const o of orderBy.reverse()) {
      out = [...out].sort((a, b) => {
        const x = a[o] ?? '';
        const y = b[o] ?? '';
        const nx = Number(x);
        const ny = Number(y);
        if (x !== '' && y !== '' && Number.isFinite(nx) && Number.isFinite(ny)) return nx - ny;
        return x < y ? -1 : x > y ? 1 : 0;
      });
    }
    return out;
  }

  value(table: string, row: Row, field: string): string {
    const [head, ...rest] = field.split('.');
    if (rest.length === 0) return row[head as string] ?? '';
    const target = this.#refs[head as string];
    if (target === undefined) return '';
    const ref = this.rows(target).find((r) => r['sys_id'] === row[head as string]);
    return ref === undefined ? '' : this.value(target, ref, rest.join('.'));
  }

  /** The handler to register on a WriteEnv. `skip` leaves a request to other handlers. */
  handler(
    skip: (req: SeenRequest) => boolean = () => false,
  ): (req: SeenRequest) => WriteReply | undefined {
    return (req) => {
      const m = /^\/api\/now\/table\/([a-z0-9_]+)(?:\/([0-9a-f]{32}))?$/.exec(req.url.pathname);
      if (m === null || skip(req)) return undefined;
      const table = m[1] as string;
      const id = m[2];
      if (!this.tables.has(table)) return undefined;
      if (req.method === 'GET') {
        const q = req.url.searchParams.get('sysparm_query') ?? '';
        const limit = Number(req.url.searchParams.get('sysparm_limit') ?? '10000');
        const fields = (req.url.searchParams.get('sysparm_fields') ?? '')
          .split(',')
          .filter(Boolean);
        const rows = (
          id === undefined ? this.find(table, q) : this.find(table, `sys_id=${id}`)
        ).slice(0, limit);
        const shaped = rows.map((r) =>
          fields.length === 0
            ? { ...r }
            : Object.fromEntries(fields.map((f) => [f, this.value(table, r, f)])),
        );
        if (id !== undefined) {
          return shaped[0] === undefined
            ? reply({ error: { message: 'No Record found' } }, 404)
            : reply({ result: shaped[0] });
        }
        return reply({ result: shaped }, 200);
      }
      const body = JSON.parse(req.body.toString('utf8') || '{}') as Record<string, unknown>;
      const asRow = Object.fromEntries(
        Object.entries(body).map(([k, v]) => [k, v === null ? '' : String(v)]),
      );
      if (req.method === 'POST') {
        const r = this.insert(table, asRow);
        return reply({ result: { sys_id: r['sys_id'] } }, 201);
      }
      const list = this.rows(table);
      const i = list.findIndex((r) => r['sys_id'] === id);
      if (i < 0) return reply({ error: { message: 'No Record found' } }, 404);
      if (req.method === 'PATCH') {
        list[i] = { ...(list[i] as Row), ...asRow };
        return reply({ result: { sys_id: id } });
      }
      if (req.method === 'DELETE') {
        list.splice(i, 1);
        return { status: 204 };
      }
      return undefined;
    };
  }
}

interface Cond {
  readonly field: string;
  readonly op: string;
  readonly value: string;
}

const OPS = ['ISNOTEMPTY', 'ISEMPTY', 'STARTSWITH', 'NOT LIKE', 'LIKE', '!=', 'IN', '='];

function parse(query: string): { groups: Cond[][]; orderBy: string[] } {
  const groups: Cond[][] = [];
  const orderBy: string[] = [];
  if (query === '') return { groups, orderBy };
  for (const seg of query.split('^')) {
    if (seg === 'EQ') continue;
    if (seg.startsWith('ORDERBY')) {
      orderBy.push(seg.replace(/^ORDERBY(DESC)?/, ''));
      continue;
    }
    const or = seg.startsWith('OR');
    const body = or ? seg.slice(2) : seg;
    const field = /^[a-z_][a-z0-9_.]*/.exec(body)?.[0] ?? '';
    const rest = body.slice(field.length);
    const op = OPS.find((o) => rest.startsWith(o)) ?? '=';
    const cond = { field, op, value: rest.slice(op.length) };
    if (or && groups.length > 0) (groups[groups.length - 1] as Cond[]).push(cond);
    else groups.push([cond]);
  }
  return { groups, orderBy };
}

function matches(store: TableStore, table: string, row: Row, c: Cond): boolean {
  const v = store.value(table, row, c.field);
  switch (c.op) {
    case '=':
      return v === c.value;
    case '!=':
      return v !== c.value;
    case 'IN':
      return c.value.split(',').includes(v);
    case 'LIKE':
      return v.includes(c.value);
    case 'NOT LIKE':
      return !v.includes(c.value);
    case 'STARTSWITH':
      return v.startsWith(c.value);
    case 'ISNOTEMPTY':
      return v !== '';
    case 'ISEMPTY':
      return v === '';
    default:
      return false;
  }
}

/** Variable type codes in the synthetic `sys_choice` rows (made up, like the rest). */
export const TYPE = {
  yesNo: '101',
  multiLine: '102',
  multipleChoice: '103',
  selectBox: '105',
  singleLine: '106',
  reference: '108',
  start: '119',
  end: '120',
  listCollector: '121',
  lookupSelect: '118',
  lookupMultiple: '122',
  split: '124',
  masked: '125',
} as const;

const TYPE_LABELS: Array<[string, string]> = [
  [TYPE.yesNo, 'Yes / No'],
  [TYPE.multiLine, 'Multi Line Text'],
  [TYPE.multipleChoice, 'Multiple Choice'],
  [TYPE.selectBox, 'Select Box'],
  [TYPE.singleLine, 'Single Line Text'],
  [TYPE.reference, 'Reference'],
  [TYPE.start, 'Container Start'],
  [TYPE.end, 'Container End'],
  [TYPE.listCollector, 'List Collector'],
  [TYPE.lookupSelect, 'Lookup Select Box'],
  [TYPE.lookupMultiple, 'Lookup Multiple Choice'],
  [TYPE.split, 'Container Split'],
  [TYPE.masked, 'Masked'],
];

export const CATALOG_ID = '0'.repeat(31) + '1';
export const CATEGORY_ID = '0'.repeat(31) + '2';
export const CRITERIA_ID = '0'.repeat(31) + '3';
export const SET_ID = '0'.repeat(31) + '4';
export const FLOW_ID = '0'.repeat(31) + '5';
export const DYN_ID = '0'.repeat(31) + '6';

/** Tables the classifier needs (all catalog tables extend sys_metadata). */
export const CATALOG_TABLES: Record<string, string> = {
  sys_metadata: '',
  sys_user: '',
  sc_cat_item: 'sys_metadata',
  sc_cat_item_category: 'sys_metadata',
  sc_cat_item_user_criteria_mtom: 'sys_metadata',
  sc_cat_item_user_criteria_no_mtom: 'sys_metadata',
  question: 'sys_metadata',
  item_option_new: 'question',
  question_choice: 'sys_metadata',
  item_option_new_set: 'sys_metadata',
  io_set_item: 'sys_metadata',
  sc_catalog: 'sys_metadata',
  sc_category: 'sys_metadata',
  user_criteria: 'sys_metadata',
  sys_ui_policy: 'sys_metadata',
  catalog_ui_policy: 'sys_ui_policy',
  sys_ui_policy_action: 'sys_metadata',
  catalog_ui_policy_action: 'sys_ui_policy_action',
  sys_script_client: 'sys_metadata',
  catalog_script_client: 'sys_script_client',
  cmn_location: '',
};

/** A store with the reference data the builds resolve against. */
export function catalogStore(extra: Record<string, Row[]> = {}): TableStore {
  return new TableStore({
    sys_choice: [
      ...TYPE_LABELS.map(([value, label]) => ({
        name: 'question',
        element: 'type',
        label,
        value,
        inactive: 'false',
        sequence: '0',
      })),
      ...[
        ['normal', '1 Column Wide'],
        ['2across', '2 Columns Wide, alternating sides'],
        ['2down', '2 Columns Wide, one side, then the other'],
      ].map(([value, label]) => ({
        name: 'question',
        element: 'layout',
        label: label as string,
        value: value as string,
        inactive: 'false',
        sequence: '0',
      })),
    ],
    sys_dictionary: [
      ...['active', 'name', 'department', 'location', 'user_name'].map((element) => ({
        name: 'sys_user',
        element,
      })),
      ...['name', 'city'].map((element) => ({ name: 'cmn_location', element })),
    ],
    sc_catalog: [{ sys_id: CATALOG_ID, title: 'Service Catalog' }],
    sc_category: [{ sys_id: CATEGORY_ID, title: 'Hardware', sc_catalog: CATALOG_ID }],
    user_criteria: [{ sys_id: CRITERIA_ID, name: 'Everyone' }],
    sys_hub_flow: [{ sys_id: FLOW_ID, name: 'Fulfil laptop', internal_name: 'fulfil_laptop' }],
    sys_filter_option_dynamic: [
      { sys_id: DYN_ID, label: 'Me', available_for_ref_qual: 'true', table: 'sys_user' },
    ],
    item_option_new_set: [
      { sys_id: SET_ID, internal_name: 'contact_set', title: 'Contact', type: 'one_to_one' },
    ],
    sc_cat_item: [],
    sc_cat_item_category: [],
    sc_cat_item_user_criteria_mtom: [],
    sc_cat_item_user_criteria_no_mtom: [],
    item_option_new: [],
    question_choice: [],
    io_set_item: [],
    catalog_ui_policy: [],
    catalog_ui_policy_action: [],
    catalog_script_client: [],
    ...extra,
  });
}

/** Registers the store on the env; password dictionary lookups stay with the env's built-in. */
export function useStore(env: WriteEnv, store: TableStore): void {
  env.on(
    store.handler(
      (req) =>
        req.url.pathname === '/api/now/table/sys_dictionary' &&
        (req.url.searchParams.get('sysparm_query') ?? '').includes('internal_type=password'),
    ),
  );
}
