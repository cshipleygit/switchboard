/** CMDB read tools (SPEC §8.9): classes, class description, CI search/get and the relation graph. */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import {
  listRecords,
  parseTotalCount,
  nextOffset,
  type DisplayValueMode,
} from '../../sn/paging.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { apiUrl } from '../../sn/urls.js';
import { validateEncodedQuery } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID, TABLE_NAME } from '../../validation/identifiers.js';
import { fitList, resolveLimit, resultBase, secretFields, shapeOptions } from '../generic/index.js';
import { limitInput, offsetInput } from '../generic/common.js';
import {
  ciSysIdInput,
  classNameInput,
  compactRelations,
  instanceUrl,
  resultObject,
} from './common.js';

// ---------------------------------------------------------------------------
// cmdb_class_list

const MAX_CLASSES = 500;
const PARENTS_PER_QUERY = 40;

interface ClassRow {
  readonly name: string;
  readonly label: string;
  readonly parent: string;
  readonly depth: number;
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Walks `super_class` links downwards, one query per level. Stops at `MAX_CLASSES`. */
async function walkClasses(
  client: SnClient,
  base: string,
  maxDepth: number,
): Promise<{ rows: ClassRow[]; capped: boolean }> {
  const rows: ClassRow[] = [];
  let level = [base];
  for (let depth = 1; depth <= maxDepth && level.length > 0; depth++) {
    const next: string[] = [];
    for (const parents of chunks(level, PARENTS_PER_QUERY)) {
      const { records } = await listRecords(client, 'sys_db_object', {
        query: `super_class.nameIN${parents.join(',')}^ORDERBYname`,
        fields: ['name', 'label', 'super_class.name'],
        limit: MAX_CLASSES,
      });
      for (const r of records) {
        const name = text(r['name']);
        if (!TABLE_NAME.test(name)) continue;
        if (rows.length >= MAX_CLASSES) return { rows, capped: true };
        rows.push({
          name,
          label: text(r['label']),
          parent: text(r['super_class.name']),
          depth,
        });
        next.push(name);
      }
    }
    level = next;
  }
  return { rows, capped: false };
}

export const cmdbClassList = defineTool({
  name: 'cmdb_class_list',
  title: 'List CI classes',
  description:
    'List CI classes below a base class (default cmdb_ci) down to depth levels (default 2), as name, label, parent and depth. text keeps classes whose name or label contains it (case-insensitive). At most 500 classes.',
  group: 'cmdb',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    baseClass: z
      .string()
      .regex(TABLE_NAME, 'must be a class (table) name such as cmdb_ci_server')
      .optional()
      .describe('Class to start from. Default cmdb_ci.'),
    text: z
      .string()
      .min(1)
      .max(100)
      .optional()
      .describe('Keep only classes whose name or label contains this text.'),
    depth: z
      .number()
      .int()
      .min(1)
      .max(5)
      .optional()
      .describe('Levels below the base class to list, 1 to 5. Default 2.'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const base = args.baseClass ?? 'cmdb_ci';
    const exists = await listRecords(client, 'sys_db_object', {
      query: `name=${base}`,
      fields: ['name', 'label'],
      limit: 1,
    });
    if (exists.records.length === 0) {
      throw new SnError('NOT_FOUND', `baseClass: no class named ${base}`);
    }
    const { rows, capped } = await walkClasses(client, base, args.depth ?? 2);
    const needle = args.text?.toLowerCase();
    const classes =
      needle === undefined
        ? rows
        : rows.filter(
            (r) => r.name.toLowerCase().includes(needle) || r.label.toLowerCase().includes(needle),
          );
    const envelope = {
      ...resultBase(ctx),
      baseClass: base,
      baseLabel: text(exists.records[0]?.['label']),
      count: classes.length,
      ...(capped ? { capped: true } : {}),
    };
    const fitted = fitList(ctx, classes as unknown as SnRecord[], envelope, 0, undefined);
    return {
      ...envelope,
      count: fitted.records.length,
      ...(fitted.truncated ? { truncated: true } : {}),
      classes: fitted.records,
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_class_describe

const MAX_ATTRIBUTES = 300;
const MAX_RULES = 100;

function objects(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value)
    ? (value.filter((v) => v !== null && typeof v === 'object') as Array<Record<string, unknown>>)
    : [];
}

export const cmdbClassDescribe = defineTool({
  name: 'cmdb_class_describe',
  title: 'Describe a CI class',
  description:
    'Describe a CI class: parent, label, attributes (name, label, type, length, mandatory, read-only, inherited), identification rules and relationship rules (which relation types the class allows). Use before cmdb_ci_upsert.',
  group: 'cmdb',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, className: classNameInput }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      apiUrl(client.origin, 'now/cmdb/meta', [args.className]),
      { kind: 'record' },
    );
    const meta = resultObject(res.body, res.status);
    const attributes = objects(meta['attributes']);
    const rules = objects(meta['relationship_rules']);
    return {
      ...resultBase(ctx),
      className: args.className,
      label: text(meta['label']),
      parent: text(meta['parent']),
      description: text(meta['description']),
      isExtendable: meta['is_extendable'] === true,
      children: objects(meta['children']).slice(0, MAX_RULES),
      attributeCount: attributes.length,
      attributes: attributes.slice(0, MAX_ATTRIBUTES).map((a) => ({
        name: text(a['element']),
        label: text(a['label']),
        type: text(a['type']),
        maxLength: a['max_length'],
        mandatory: a['is_mandatory'] === true,
        readOnly: a['is_read_only'] === true,
        inherited: a['is_inherited'] === true,
      })),
      identificationRules: meta['identification_rules'] ?? null,
      relationshipRuleCount: rules.length,
      relationshipRules: rules.slice(0, MAX_RULES),
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_ci_search

export const cmdbCiSearch = defineTool({
  name: 'cmdb_ci_search',
  title: 'Search CIs of a class',
  description:
    'Query CIs of one class (including its subclasses) with an encoded query, through the CMDB Instance API. Returns sys_id and name per CI, paged with limit/offset. Use cmdb_ci_get for the attributes.',
  group: 'cmdb',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    query: z
      .string()
      .max(4000)
      .optional()
      .describe('Encoded query, e.g. nameLIKEweb^operational_status=1. Omit for all CIs.'),
    limit: limitInput,
    offset: offsetInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const limit = resolveLimit(ctx, args.limit);
    const offset = args.offset ?? 0;
    const query =
      args.query === undefined || args.query.trim() === ''
        ? undefined
        : validateEncodedQuery(args.query, 'query').query;
    const res = await client.get<{ result?: unknown }>(
      instanceUrl(client.origin, args.className, [], {
        sysparm_query: query,
        sysparm_limit: limit,
        sysparm_offset: offset === 0 ? undefined : offset,
      }),
    );
    const result = res.body?.result;
    if (!Array.isArray(result)) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
        httpStatus: res.status,
      });
    }
    const total = parseTotalCount(res.headers);
    const records = result as SnRecord[];
    const envelope = {
      ...resultBase(ctx),
      className: args.className,
      count: records.length,
      ...(total === undefined ? {} : { total }),
    };
    const fitted = fitList(
      ctx,
      records,
      envelope,
      offset,
      nextOffset(offset, records.length, limit, total),
    );
    return {
      ...envelope,
      count: fitted.records.length,
      ...(fitted.truncated ? { truncated: true } : {}),
      ...(fitted.nextOffset === undefined ? {} : { nextOffset: fitted.nextOffset }),
      records: fitted.records,
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_ci_get

export const cmdbCiGet = defineTool({
  name: 'cmdb_ci_get',
  title: 'Get a CI with its relations',
  description:
    'Get one CI by class and sys_id: its attributes plus inbound and outbound relations (relation sys_id, type, the CI at the other end). Long text is cut and password fields are redacted. For a wider graph use cmdb_ci_relations.',
  group: 'cmdb',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    sysId: ciSysIdInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      instanceUrl(client.origin, args.className, [args.sysId]),
      { kind: 'record' },
    );
    const result = resultObject(res.body, res.status);
    const attributes = (result['attributes'] ?? {}) as SnRecord;
    const redact = await secretFields(ctx, args.className);
    const inbound = compactRelations(result['inbound_relations']);
    const outbound = compactRelations(result['outbound_relations']);
    return {
      ...resultBase(ctx),
      className: args.className,
      sysId: args.sysId,
      attributes: shapeRecord(attributes, shapeOptions(ctx, redact)),
      inbound: inbound.relations,
      outbound: outbound.relations,
      ...(inbound.total > inbound.relations.length ? { inboundTotal: inbound.total } : {}),
      ...(outbound.total > outbound.relations.length ? { outboundTotal: outbound.total } : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_ci_relations

const MAX_NODES = 200;
const IDS_PER_QUERY = 50;
const REL_TYPE_NAME = /^[A-Za-z0-9 _:.()/-]{1,80}$/;

interface Node {
  readonly sysId: string;
  name: string;
  readonly depth: number;
}

interface Edge {
  readonly relSysId: string;
  readonly parent: string;
  readonly child: string;
  readonly type: string;
}

function pairOf(value: unknown): { id: string; name: string } {
  if (value !== null && typeof value === 'object') {
    const o = value as Record<string, unknown>;
    return { id: text(o['value']), name: text(o['display_value']) };
  }
  return { id: text(value), name: '' };
}

export const cmdbCiRelations = defineTool({
  name: 'cmdb_ci_relations',
  title: 'Relationship graph of a CI',
  description:
    'Breadth-first relationship graph around a CI, read from cmdb_rel_ci: nodes (sys_id, name, depth) and edges (parent, child, type). depth 1-3 (default 1), direction up (parents), down (children) or both. At most 200 nodes.',
  group: 'cmdb',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    sysId: ciSysIdInput,
    depth: z.number().int().min(1).max(3).optional().describe('Hops to follow, 1 to 3. Default 1.'),
    direction: z
      .enum(['up', 'down', 'both'])
      .optional()
      .describe(
        'down = CIs that are children of this one, up = its parents, both (default). The parent/child sides are those of the relation type.',
      ),
    relTypes: z
      .array(z.string().max(80))
      .max(20)
      .optional()
      .describe('Only follow these relationship types by name, e.g. ["Runs on::Runs"].'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const direction = args.direction ?? 'both';
    const maxDepth = args.depth ?? 1;
    for (const t of args.relTypes ?? []) {
      if (!REL_TYPE_NAME.test(t)) {
        throw new ValidationError('relTypes', 'a type name has characters that are not allowed');
      }
    }
    const typeFilter =
      args.relTypes === undefined || args.relTypes.length === 0
        ? ''
        : `^type.nameIN${args.relTypes.join(',')}`;

    const nodes = new Map<string, Node>([[args.sysId, { sysId: args.sysId, name: '', depth: 0 }]]);
    const edges = new Map<string, Edge>();
    let truncated = false;
    let frontier = [args.sysId];

    for (let depth = 1; depth <= maxDepth && frontier.length > 0 && !truncated; depth++) {
      const found: string[] = [];
      const sides =
        direction === 'both'
          ? (['parent', 'child'] as const)
          : ([direction === 'down' ? 'parent' : 'child'] as const);
      for (const side of sides) {
        for (const ids of chunks(frontier, IDS_PER_QUERY)) {
          const { records } = await listRecords(client, 'cmdb_rel_ci', {
            query: `${side}IN${ids.join(',')}${typeFilter}`,
            fields: ['sys_id', 'parent', 'child', 'type'],
            limit: 1000,
            displayValue: 'both' satisfies DisplayValueMode,
          });
          for (const r of records) {
            const relSysId = pairOf(r['sys_id']).id;
            const parent = pairOf(r['parent']);
            const child = pairOf(r['child']);
            if (!SYS_ID.test(relSysId) || !SYS_ID.test(parent.id) || !SYS_ID.test(child.id))
              continue;
            for (const end of [parent, child]) {
              const known = nodes.get(end.id);
              if (known !== undefined) {
                if (known.name === '') known.name = end.name;
                continue;
              }
              if (nodes.size >= MAX_NODES) {
                truncated = true;
                continue;
              }
              nodes.set(end.id, { sysId: end.id, name: end.name, depth });
              found.push(end.id);
            }
            if (nodes.has(parent.id) && nodes.has(child.id)) {
              edges.set(relSysId, {
                relSysId,
                parent: parent.id,
                child: child.id,
                type: pairOf(r['type']).name,
              });
            }
          }
        }
      }
      frontier = found;
    }

    const envelope = {
      ...resultBase(ctx),
      root: args.sysId,
      direction,
      depth: maxDepth,
      nodeCount: nodes.size,
      nodes: [...nodes.values()],
    };
    const fitted = fitList(
      ctx,
      [...edges.values()] as unknown as SnRecord[],
      envelope,
      0,
      undefined,
    );
    return {
      ...envelope,
      edgeCount: fitted.records.length,
      ...(truncated || fitted.truncated ? { truncated: true } : {}),
      edges: fitted.records,
    };
  },
});
