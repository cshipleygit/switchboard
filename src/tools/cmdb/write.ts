/**
 * CMDB write tools (SPEC §8.9), tier `cmdb_write`: `cmdb_ci_upsert` (Identification and
 * Reconciliation), `cmdb_ci_update`, `cmdb_relation_add` and `cmdb_relation_delete`.
 *
 * Confirmed on the PDI (PLAN.md Platform facts, 2026-11-22): IRE takes the data source as the
 * `sysparm_data_source` query parameter and answers HTTP 200 even when it refuses an item (the
 * item then carries `errors`), so the body is always inspected.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { resolveReference, type ReferenceTarget } from '../../sn/references.js';
import { servicesFor } from '../../sn/services.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { apiUrl } from '../../sn/urls.js';
import { assertWritableFields, validateFieldMap, type FieldMap } from '../../validation/fields.js';
import { SYS_ID, tableName } from '../../validation/identifiers.js';
import { resultBase, shapeOptions } from '../generic/index.js';
import { changeLines } from '../itsm/common.js';
import {
  ciSysIdInput,
  classNameInput,
  compactRelations,
  instanceUrl,
  resolveSource,
  resultObject,
  sourceInput,
} from './common.js';
import type { ToolContext } from '../../server/define-tool.js';

const valueInput = z.union([z.string().max(10_000), z.number(), z.boolean()]);

const valuesInput = z
  .record(z.string().max(80), valueInput)
  .describe(
    'CI attributes as field name to value, e.g. {"name": "web01", "ip_address": "10.0.0.5"}. Reference fields take a sys_id. System (sys_*) and password fields are refused.',
  );

const REL_TYPE: ReferenceTarget = { table: 'cmdb_rel_type', matchFields: ['name'] };

/** Validates a field map for a CI class: shape, `sys_*`, and the class's password fields. */
async function checkedFields(
  ctx: ToolContext,
  className: string,
  values: unknown,
  argument: string,
): Promise<FieldMap> {
  const client = await ctx.instance.client();
  const fields = validateFieldMap(values, argument);
  const passwordFields = await servicesFor(client).classifier.passwordFields(tableName(className));
  assertWritableFields(fields, argument, { passwordFields });
  return fields;
}

// ---------------------------------------------------------------------------
// cmdb_ci_upsert

const relatedCi = z.object({
  className: classNameInput,
  values: valuesInput,
  type: z
    .string()
    .min(1)
    .max(80)
    .describe('Relationship type name, e.g. "Runs on::Runs" (parent side first).'),
  direction: z
    .enum(['outbound', 'inbound'])
    .describe('outbound = the CI above is the parent of this one, inbound = it is the child.'),
});

interface IreItem {
  readonly className?: unknown;
  readonly operation?: unknown;
  readonly sysId?: unknown;
  readonly errors?: unknown;
  readonly warningCount?: unknown;
}

const asList = (v: unknown): IreItem[] =>
  Array.isArray(v) ? (v.filter((i) => i !== null && typeof i === 'object') as IreItem[]) : [];

function ireErrors(items: readonly IreItem[]): Array<{ error: string; message: string }> {
  const out: Array<{ error: string; message: string }> = [];
  for (const item of items) {
    for (const e of asList(item.errors)) {
      const o = e as Record<string, unknown>;
      out.push({
        error: typeof o['error'] === 'string' ? o['error'] : 'UNKNOWN',
        message: typeof o['message'] === 'string' ? o['message'] : '',
      });
    }
  }
  return out;
}

function ireItem(item: IreItem | undefined): {
  className: string;
  operation: string;
  sysId: string;
} {
  return {
    className: typeof item?.className === 'string' ? item.className : '',
    operation: typeof item?.operation === 'string' ? item.operation : '',
    sysId: typeof item?.sysId === 'string' && SYS_ID.test(item.sysId) ? item.sysId : '',
  };
}

export const cmdbCiUpsert = defineTool({
  name: 'cmdb_ci_upsert',
  title: 'Create or update a CI (IRE)',
  description:
    'Create or update a CI through Identification and Reconciliation, which matches existing CIs instead of making duplicates. The only way to create a CI. Optional relations name related CIs (also identified by IRE). Returns the operation and sys_id.',
  group: 'cmdb',
  tier: 'cmdb_write',
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    values: valuesInput,
    relations: z
      .array(relatedCi)
      .max(20)
      .optional()
      .describe('Related CIs to identify and link to this one.'),
    dataSource: sourceInput,
  }),
  summary: (args) => ({
    action: 'Create or update a CI through IRE',
    target: `a ${String(args['className'])} CI`,
    changes: changeLines(Object.keys((args['values'] ?? {}) as object)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const main = await checkedFields(ctx, args.className, args.values, 'values');
    const items: Array<{ className: string; values: FieldMap }> = [
      { className: args.className, values: main },
    ];
    const relations: Array<{ type: string; parent: number; child: number }> = [];
    for (const [i, rel] of (args.relations ?? []).entries()) {
      const values = await checkedFields(ctx, rel.className, rel.values, `relations.${i}.values`);
      items.push({ className: rel.className, values });
      const index = items.length - 1;
      relations.push(
        rel.direction === 'outbound'
          ? { type: rel.type, parent: 0, child: index }
          : { type: rel.type, parent: index, child: 0 },
      );
    }
    const dataSource = await resolveSource(ctx, args.dataSource);

    const res = await client.request<{ result?: unknown }>(
      'POST',
      apiUrl(client.origin, 'now/identifyreconcile', [], { sysparm_data_source: dataSource }),
      { kind: 'collection', body: { json: { items, relations } } },
    );
    const result = resultObject(res.body, res.status);
    const resultItems = asList(result['items']);
    const problems = ireErrors([...resultItems, ...asList(result['relations'])]);
    if (problems.length > 0 || result['hasError'] === true) {
      const first = problems[0];
      throw new SnError(
        'SN_BAD_REQUEST',
        `Identification and Reconciliation refused the CI: ${first?.error ?? 'error'}${
          first?.message ? ` (${first.message})` : ''
        }`,
        { httpStatus: res.status, data: { errors: problems.slice(0, 10) } },
      );
    }
    const [first, ...rest] = resultItems;
    return {
      ...resultBase(ctx),
      ...ireItem(first),
      dataSource,
      related: rest.map(ireItem),
      relations: asList(result['relations']).map(ireItem),
      ...(result['hasWarning'] === true ? { hasWarning: true } : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_ci_update

export const cmdbCiUpdate = defineTool({
  name: 'cmdb_ci_update',
  title: 'Update CI attributes',
  description:
    'Update attributes of a CI by class and sys_id through the CMDB Instance API. Only the attributes you pass change. System (sys_*) and password fields are refused. source defaults to the instance cmdb.discoverySource.',
  group: 'cmdb',
  tier: 'cmdb_write',
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    sysId: ciSysIdInput,
    attributes: valuesInput,
    source: sourceInput,
  }),
  summary: (args) => ({
    action: 'Update a CI',
    target: `${String(args['className'])} ${String(args['sysId'])}`,
    changes: changeLines(Object.keys((args['attributes'] ?? {}) as object)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const attributes = await checkedFields(ctx, args.className, args.attributes, 'attributes');
    const source = await resolveSource(ctx, args.source);
    const res = await client.request<{ result?: unknown }>(
      'PATCH',
      instanceUrl(client.origin, args.className, [args.sysId]),
      { kind: 'record', body: { json: { attributes, source } } },
    );
    const result = resultObject(res.body, res.status);
    const returned = (result['attributes'] ?? {}) as SnRecord;
    const changed: SnRecord = {};
    for (const key of Object.keys(attributes)) {
      if (key in returned) changed[key] = returned[key];
    }
    return {
      ...resultBase(ctx),
      className: args.className,
      sysId: args.sysId,
      updated: true,
      source,
      record: shapeRecord(changed, shapeOptions(ctx, new Set())),
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_relation_add

const relationEnd = z.object({
  target: z
    .string()
    .regex(SYS_ID, 'must be a sys_id')
    .describe('sys_id of the CI at the other end.'),
  type: z
    .string()
    .min(1)
    .max(80)
    .describe('Relationship type: cmdb_rel_type sys_id or name, e.g. "Runs on::Runs".'),
});

async function relationBody(
  ctx: ToolContext,
  ends: ReadonlyArray<{ target: string; type: string }> | undefined,
  argument: string,
): Promise<Array<{ type: string; target: string }> | undefined> {
  if (ends === undefined || ends.length === 0) return undefined;
  const client = await ctx.instance.client();
  const out: Array<{ type: string; target: string }> = [];
  for (const [i, end] of ends.entries()) {
    const type = await resolveReference(client, REL_TYPE, end.type, `${argument}.${i}.type`);
    out.push({ type: type.sysId, target: end.target });
  }
  return out;
}

export const cmdbRelationAdd = defineTool({
  name: 'cmdb_relation_add',
  title: 'Add CI relations',
  description:
    'Add relations to a CI through the CMDB Instance API. outbound = this CI is the parent of the target, inbound = it is the child. Types can be names (e.g. "Runs on::Runs") or sys_ids. Returns the CI relations afterwards, with relation sys_ids.',
  group: 'cmdb',
  tier: 'cmdb_write',
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    sysId: ciSysIdInput,
    outbound: z
      .array(relationEnd)
      .max(20)
      .optional()
      .describe('Relations where this CI is the parent.'),
    inbound: z
      .array(relationEnd)
      .max(20)
      .optional()
      .describe('Relations where this CI is the child.'),
    source: sourceInput,
  }),
  summary: (args) => {
    const list = (ends: typeof args.outbound, label: string): string[] =>
      (ends ?? []).map((r) => `${label} ${r.type} ${r.target}`);
    return {
      action: 'Add relations to a CI',
      target: `${args.className} ${args.sysId}`,
      changes: [...list(args.outbound, 'outbound'), ...list(args.inbound, 'inbound')],
      irreversible: false,
    };
  },
  handler: async (args, ctx) => {
    const outbound = await relationBody(ctx, args.outbound, 'outbound');
    const inbound = await relationBody(ctx, args.inbound, 'inbound');
    if (outbound === undefined && inbound === undefined) {
      throw new SnError(
        'VALIDATION_ERROR',
        'outbound: pass at least one outbound or inbound relation',
        {
          data: { argument: 'outbound' },
        },
      );
    }
    const client = await ctx.instance.client();
    const source = await resolveSource(ctx, args.source);
    const res = await client.request<{ result?: unknown }>(
      'POST',
      instanceUrl(client.origin, args.className, [args.sysId, 'relation']),
      {
        kind: 'record',
        body: {
          json: {
            source,
            ...(outbound === undefined ? {} : { outbound_relations: outbound }),
            ...(inbound === undefined ? {} : { inbound_relations: inbound }),
          },
        },
      },
    );
    const result = resultObject(res.body, res.status);
    const out = compactRelations(result['outbound_relations']);
    const inn = compactRelations(result['inbound_relations']);
    return {
      ...resultBase(ctx),
      className: args.className,
      sysId: args.sysId,
      added: (outbound?.length ?? 0) + (inbound?.length ?? 0),
      outbound: out.relations,
      inbound: inn.relations,
    };
  },
});

// ---------------------------------------------------------------------------
// cmdb_relation_delete

export const cmdbRelationDelete = defineTool({
  name: 'cmdb_relation_delete',
  title: 'Delete a CI relation',
  description:
    'Delete one relation of a CI by its relation sys_id (from cmdb_ci_get or cmdb_ci_relations). The CIs themselves stay. Cannot be undone.',
  group: 'cmdb',
  tier: 'cmdb_write',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    className: classNameInput,
    sysId: ciSysIdInput,
    relSysId: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .describe('The relation sys_id (a cmdb_rel_ci record).'),
  }),
  summary: (args) => ({
    action: 'Delete a CI relation',
    target: `relation ${String(args['relSysId'])} of ${String(args['className'])} ${String(args['sysId'])}`,
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown }>(
      'DELETE',
      instanceUrl(client.origin, args.className, [args.sysId, 'relation', args.relSysId]),
      { kind: 'record' },
    );
    const result = (res.body?.result ?? {}) as Record<string, unknown>;
    return {
      ...resultBase(ctx),
      className: args.className,
      sysId: args.sysId,
      deleted: true,
      relSysId: args.relSysId,
      remainingOutbound: Array.isArray(result['outbound_relations'])
        ? result['outbound_relations'].length
        : undefined,
      remainingInbound: Array.isArray(result['inbound_relations'])
        ? result['inbound_relations'].length
        : undefined,
    };
  },
});
