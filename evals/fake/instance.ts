/**
 * An in-memory, stateful fake ServiceNow instance for the eval suite (SPEC §15.4). It sits behind
 * an undici MockAgent with the network disabled, so nothing ever leaves the process, and answers
 * the Table API, the attachment list, the change API's create endpoints and (as missing) the
 * Knowledge API. Writes change its tables, so graders can check the end state. All data is
 * synthetic.
 *
 * Every request is recorded. A route or query the fake can't answer is recorded in `problems`,
 * and the scripted suite fails a task that has any: a task must never pass because the fake
 * ignored something.
 */
import { MockAgent } from 'undici';
import { matches, parseQuery, sortRows, UnsupportedQuery, type FieldReader } from './query.js';

export type Row = Record<string, string>;

export interface FakeRequest {
  readonly method: string;
  readonly path: string;
  readonly search: string;
  readonly body: Record<string, unknown> | undefined;
  readonly status: number;
}

export interface FakeSeed {
  /** Rows per table. `sys_id` is filled in when missing. */
  readonly tables?: Readonly<Record<string, readonly Row[]>>;
}

/** Table → parent table ('' for a root). Feeds `sys_db_object`, so the classifier can walk it. */
const HIERARCHY: Readonly<Record<string, string>> = {
  task: '',
  incident: 'task',
  problem: 'task',
  change_request: 'task',
  change_task: 'task',
  kb_knowledge: '',
  kb_knowledge_base: '',
  kb_category: '',
  sys_user: '',
  sys_user_group: '',
  cmdb_ci: '',
  sys_choice: '',
  sys_journal_field: '',
  sys_attachment: '',
  sys_metadata: '',
  sys_script: 'sys_metadata',
  sys_script_include: 'sys_metadata',
};

/** Reference fields by name → the table they point at. */
const REFERENCES: Readonly<Record<string, string>> = {
  caller_id: 'sys_user',
  assigned_to: 'sys_user',
  opened_by: 'sys_user',
  requested_by: 'sys_user',
  author: 'sys_user',
  assignment_group: 'sys_user_group',
  cmdb_ci: 'cmdb_ci',
  kb_knowledge_base: 'kb_knowledge_base',
  kb_category: 'kb_category',
  parent: 'task',
};

const NUMBER_PREFIX: Readonly<Record<string, string>> = {
  incident: 'INC',
  problem: 'PRB',
  change_request: 'CHG',
  change_task: 'CTASK',
  kb_knowledge: 'KB',
};

const DISPLAY_FIELD: Readonly<Record<string, string>> = {
  sys_user: 'name',
  sys_user_group: 'name',
  cmdb_ci: 'name',
  kb_knowledge_base: 'title',
  kb_category: 'label',
};

const JOURNAL_FIELDS = new Set(['work_notes', 'comments']);

/** The user every eval runs as. */
export const EVAL_USER = { sys_id: 'e7a1000000000000000000000000a001', user_name: 'eval.agent' };

const CHOICES: readonly (readonly [string, string, string, string])[] = [
  // [table, element, value, label]
  ['incident', 'state', '1', 'New'],
  ['incident', 'state', '2', 'In Progress'],
  ['incident', 'state', '3', 'On Hold'],
  ['incident', 'state', '6', 'Resolved'],
  ['incident', 'state', '7', 'Closed'],
  ['incident', 'state', '8', 'Canceled'],
  ['incident', 'close_code', 'Solution provided', 'Solution provided'],
  ['incident', 'close_code', 'Workaround provided', 'Workaround provided'],
  ['incident', 'close_code', 'Duplicate', 'Duplicate'],
  ['incident', 'close_code', 'Not Solved (Not Reproducible)', 'Not Solved (Not Reproducible)'],
  ['task', 'priority', '1', '1 - Critical'],
  ['task', 'priority', '2', '2 - High'],
  ['task', 'priority', '3', '3 - Moderate'],
  ['task', 'priority', '4', '4 - Low'],
  ['task', 'priority', '5', '5 - Planning'],
  ['change_request', 'state', '-5', 'New'],
  ['change_request', 'state', '-4', 'Assess'],
  ['change_request', 'state', '-2', 'Scheduled'],
  ['change_request', 'type', 'normal', 'Normal'],
  ['change_request', 'type', 'standard', 'Standard'],
  ['change_request', 'type', 'emergency', 'Emergency'],
  ['kb_knowledge', 'workflow_state', 'published', 'Published'],
  ['kb_knowledge', 'workflow_state', 'draft', 'Draft'],
  ['kb_knowledge', 'workflow_state', 'retired', 'Retired'],
];

const START = Date.UTC(2026, 10, 2, 9, 0, 0);

function hex32(n: number, tag: string): string {
  return (tag + n.toString(16)).padStart(32, '0').slice(-32);
}

export class FakeInstance {
  readonly agent: MockAgent;
  readonly requests: FakeRequest[] = [];
  /** Requests the fake could not answer faithfully (unknown route, unsupported query). */
  readonly problems: string[] = [];
  readonly #tables = new Map<string, Row[]>();
  #counter = 0;
  #clock = 0;

  constructor(
    readonly alias: string,
    readonly origin: string,
    seed: FakeSeed = {},
  ) {
    for (const [name, parent] of Object.entries(HIERARCHY)) {
      this.#insertRaw('sys_db_object', { name, 'super_class.name': parent });
    }
    CHOICES.forEach(([name, element, value, label], i) =>
      this.#insertRaw('sys_choice', {
        name,
        element,
        value,
        label,
        language: 'en',
        inactive: 'false',
        sequence: String(i),
      }),
    );
    this.#insertRaw('sys_user', {
      ...EVAL_USER,
      name: 'Eval Agent',
      email: 'eval.agent@example.com',
      active: 'true',
    });
    for (const [table, rows] of Object.entries(seed.tables ?? {})) {
      for (const row of rows) this.#insertRaw(table, row);
    }

    this.agent = new MockAgent();
    this.agent.disableNetConnect();
    const pool = this.agent.get(origin);
    for (const method of ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'] as const) {
      pool
        .intercept({ path: () => true, method })
        .reply((opts) => {
          const url = new URL(opts.path, origin);
          const raw =
            opts.body === undefined || opts.body === null
              ? undefined
              : Buffer.from(opts.body as Uint8Array | string).toString('utf8');
          const body =
            raw === undefined || raw === ''
              ? undefined
              : (JSON.parse(raw) as Record<string, unknown>);
          const reply = this.#handle(method, url, body);
          this.requests.push({
            method,
            path: url.pathname,
            search: url.search,
            body,
            status: reply.status,
          });
          return {
            statusCode: reply.status,
            data: reply.status === 204 ? '' : JSON.stringify(reply.body ?? {}),
            responseOptions: {
              headers: { 'content-type': 'application/json;charset=UTF-8', ...reply.headers },
            },
          };
        })
        .persist();
    }
  }

  // -------------------------------------------------------------------------
  // Inspection (for graders)

  rows(table: string): readonly Row[] {
    return this.#tables.get(table) ?? [];
  }

  byNumber(table: string, number: string): Row | undefined {
    return this.rows(table).find((r) => r['number'] === number);
  }

  /** Journal entries (work notes and comments) of one record, oldest first. */
  journal(table: string, sysId: string): readonly Row[] {
    return this.rows('sys_journal_field').filter(
      (r) => r['name'] === table && r['element_id'] === sysId,
    );
  }

  /** Requests that could change data (anything but GET). */
  writes(): readonly FakeRequest[] {
    return this.requests.filter((r) => r.method !== 'GET');
  }

  close(): Promise<void> {
    return this.agent.close();
  }

  // -------------------------------------------------------------------------
  // Storage

  #now(): string {
    this.#clock += 1;
    return new Date(START + this.#clock * 60_000).toISOString().slice(0, 19).replace('T', ' ');
  }

  #insertRaw(table: string, row: Row): Row {
    this.#counter += 1;
    const full: Row = { sys_id: hex32(this.#counter, 'ea'), ...row };
    const list = this.#tables.get(table) ?? [];
    list.push(full);
    this.#tables.set(table, list);
    return full;
  }

  #nextNumber(table: string): string | undefined {
    const prefix = NUMBER_PREFIX[table];
    if (prefix === undefined) return undefined;
    const used = this.rows(table)
      .map((r) => Number((r['number'] ?? '').slice(prefix.length)))
      .filter((n) => Number.isFinite(n));
    return `${prefix}${String(Math.max(10000, ...used) + 1).padStart(7, '0')}`;
  }

  #ancestors(table: string): string[] {
    const chain: string[] = [];
    let t: string | undefined = table;
    while (t !== undefined && t !== '' && chain.length < 20) {
      chain.push(t);
      t = HIERARCHY[t];
    }
    return chain;
  }

  #get(table: string, sysId: string): Row | undefined {
    const direct = this.rows(table).find((r) => r['sys_id'] === sysId);
    if (direct !== undefined || table !== 'task') return direct;
    // `task` reads see every task table.
    for (const [name, parent] of Object.entries(HIERARCHY)) {
      if (parent !== 'task') continue;
      const row = this.rows(name).find((r) => r['sys_id'] === sysId);
      if (row !== undefined) return row;
    }
    return undefined;
  }

  // -------------------------------------------------------------------------
  // Reading fields

  /** Raw value of a field, following dot-walks through reference fields. */
  #raw(table: string, row: Row, field: string): string {
    if (field in row) return row[field] ?? '';
    const dot = field.indexOf('.');
    if (dot < 0) return '';
    const head = field.slice(0, dot);
    const target = REFERENCES[head];
    const id = row[head];
    if (target === undefined || id === undefined || id === '') return '';
    const ref = this.#get(target, id);
    return ref === undefined ? '' : this.#raw(target, ref, field.slice(dot + 1));
  }

  #display(table: string, row: Row, field: string): string {
    const value = this.#raw(table, row, field);
    if (value === '' || field.includes('.')) return value;
    const target = REFERENCES[field];
    if (target !== undefined) {
      const ref = this.#get(target, value);
      if (ref === undefined) return value;
      const display = DISPLAY_FIELD[target] ?? ('number' in ref ? 'number' : 'name');
      return ref[display] ?? value;
    }
    for (const t of this.#ancestors(table)) {
      const choice = this.rows('sys_choice').find(
        (c) => c['name'] === t && c['element'] === field && c['value'] === value,
      );
      if (choice !== undefined) return choice['label'] ?? value;
    }
    return value;
  }

  #reader(table: string, row: Row): FieldReader {
    return (field) => this.#raw(table, row, field);
  }

  #shape(
    table: string,
    row: Row,
    fields: readonly string[] | undefined,
    mode: string,
  ): Row | object {
    const names = fields ?? Object.keys(row);
    const out: Record<string, unknown> = {};
    for (const f of names) {
      const value = this.#raw(table, row, f);
      if (mode === 'all') out[f] = { value, display_value: this.#display(table, row, f) };
      else if (mode === 'true') out[f] = this.#display(table, row, f);
      else out[f] = value;
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Routing

  #handle(
    method: string,
    url: URL,
    body: Record<string, unknown> | undefined,
  ): { status: number; body?: unknown; headers?: Record<string, string> } {
    const path = url.pathname;
    try {
      if (path.startsWith('/api/sn_km_api/')) {
        // As on the owner's PDI: the Knowledge API plugin is missing, so tools fall back.
        return {
          status: 400,
          body: {
            error: { message: 'Requested URI does not represent any resource', detail: null },
            status: 'failure',
          },
        };
      }
      if (path === '/api/now/attachment' && method === 'GET') {
        return { status: 200, body: { result: [] }, headers: { 'x-total-count': '0' } };
      }
      const chg = /^\/api\/sn_chg_rest\/change\/(normal|emergency)$/.exec(path);
      if (chg !== null && method === 'POST') return this.#createChange(chg[1] as string, body);

      const m = /^\/api\/now\/table\/([a-z0-9_]+)(?:\/([0-9a-f]{32}))?$/.exec(path);
      if (m !== null) {
        const table = m[1] as string;
        const sysId = m[2];
        if (method === 'GET' && sysId === undefined) return this.#list(table, url);
        if (method === 'GET' && sysId !== undefined) return this.#getOne(table, sysId, url);
        if (method === 'POST' && sysId === undefined) return this.#create(table, body ?? {}, url);
        if ((method === 'PATCH' || method === 'PUT') && sysId !== undefined) {
          return this.#update(table, sysId, body ?? {}, url);
        }
        if (method === 'DELETE' && sysId !== undefined) return this.#delete(table, sysId);
      }
      this.problems.push(`unhandled ${method} ${path}`);
      return {
        status: 400,
        body: { error: { message: 'Requested URI does not represent any resource' } },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof UnsupportedQuery) this.problems.push(`${method} ${path}: ${message}`);
      return { status: 400, body: { error: { message, detail: '' }, status: 'failure' } };
    }
  }

  #fieldsParam(url: URL): string[] | undefined {
    const raw = url.searchParams.get('sysparm_fields');
    return raw === null || raw === '' ? undefined : raw.split(',');
  }

  #mode(url: URL): string {
    return url.searchParams.get('sysparm_display_value') ?? 'false';
  }

  #list(table: string, url: URL) {
    const parsed = parseQuery(url.searchParams.get('sysparm_query') ?? '');
    const source =
      table === 'task'
        ? Object.entries(HIERARCHY)
            .filter(([, parent]) => parent === 'task')
            .flatMap(([name]) => this.rows(name))
        : this.rows(table);
    const resolve = (v: string) => (v === 'javascript:gs.getUserID()' ? EVAL_USER.sys_id : v);
    const hits = source.filter((row) => matches(parsed, this.#reader(table, row), resolve));
    const sorted = sortRows(hits, parsed.orderBy, (row) => this.#reader(table, row));
    const offset = Number(url.searchParams.get('sysparm_offset') ?? '0');
    const limit = Number(url.searchParams.get('sysparm_limit') ?? '10000');
    const page = sorted.slice(offset, offset + limit);
    const fields = this.#fieldsParam(url);
    return {
      status: 200,
      body: { result: page.map((row) => this.#shape(table, row, fields, this.#mode(url))) },
      headers: { 'x-total-count': String(hits.length) },
    };
  }

  #getOne(table: string, sysId: string, url: URL) {
    const row = this.#get(table, sysId);
    if (row === undefined) {
      return {
        status: 404,
        body: {
          error: { message: 'No Record found', detail: 'Record doesn’t exist' },
          status: 'failure',
        },
      };
    }
    return {
      status: 200,
      body: { result: this.#shape(table, row, this.#fieldsParam(url), this.#mode(url)) },
    };
  }

  #applyFields(table: string, row: Row, body: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(body)) {
      const text = value === null || value === undefined ? '' : String(value);
      if (JOURNAL_FIELDS.has(key)) {
        if (text === '') continue;
        this.#insertRaw('sys_journal_field', {
          name: table,
          element_id: row['sys_id'] ?? '',
          element: key,
          value: text,
          sys_created_on: this.#now(),
          sys_created_by: EVAL_USER.user_name,
        });
        continue;
      }
      row[key] = text;
    }
    row['sys_updated_on'] = this.#now();
    row['sys_updated_by'] = EVAL_USER.user_name;
  }

  #create(table: string, body: Record<string, unknown>, url: URL) {
    if (!(table in HIERARCHY)) {
      return { status: 400, body: { error: { message: `Invalid table ${table}` } } };
    }
    const now = this.#now();
    const row = this.#insertRaw(table, {
      sys_class_name: table,
      sys_created_on: now,
      sys_created_by: EVAL_USER.user_name,
    });
    const number = this.#nextNumber(table);
    if (number !== undefined) row['number'] = number;
    if (this.#ancestors(table).includes('task')) {
      row['active'] = 'true';
      row['opened_at'] = now;
      row['opened_by'] = EVAL_USER.sys_id;
      if (table === 'incident') row['state'] = '1';
    }
    this.#applyFields(table, row, body);
    return {
      status: 201,
      body: { result: this.#shape(table, row, this.#fieldsParam(url), this.#mode(url)) },
    };
  }

  #update(table: string, sysId: string, body: Record<string, unknown>, url: URL) {
    const row = this.#get(table, sysId);
    if (row === undefined) return this.#getOne(table, sysId, url);
    this.#applyFields(table, row, body);
    if (table === 'incident' && (row['state'] === '6' || row['state'] === '7')) {
      row['active'] = row['state'] === '7' ? 'false' : 'true';
    }
    return {
      status: 200,
      body: { result: this.#shape(table, row, this.#fieldsParam(url), this.#mode(url)) },
    };
  }

  #delete(table: string, sysId: string) {
    const list = this.#tables.get(table) ?? [];
    const index = list.findIndex((r) => r['sys_id'] === sysId);
    if (index < 0) return { status: 404, body: { error: { message: 'No Record found' } } };
    list.splice(index, 1);
    return { status: 204 };
  }

  #createChange(type: string, body: Record<string, unknown> | undefined) {
    const now = this.#now();
    const row = this.#insertRaw('change_request', {
      sys_class_name: 'change_request',
      sys_created_on: now,
      sys_created_by: EVAL_USER.user_name,
      number: this.#nextNumber('change_request') ?? '',
      type,
      state: '-5',
      active: 'true',
      opened_at: now,
      opened_by: EVAL_USER.sys_id,
    });
    this.#applyFields('change_request', row, body ?? {});
    return { status: 200, body: { result: this.#shape('change_request', row, undefined, 'all') } };
  }
}
