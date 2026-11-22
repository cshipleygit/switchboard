/**
 * `table_schema` and `table_find` (SPEC §8.2), plus `lookupFields`, which finds the fields a
 * table can be looked up by (used by `record_lookup`; domain tools can reuse it).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { listRecords } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import { freeTextQueryValue } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { tableName } from '../../validation/identifiers.js';
import { limitInput, limitsOf, resolveLimit, resultBase, tableInput } from './common.js';

function text(record: Record<string, unknown>, key: string): string {
  const v = record[key];
  return typeof v === 'string' ? v : '';
}

function flag(record: Record<string, unknown>, key: string): boolean {
  return text(record, key) === 'true';
}

export interface FieldInfo {
  readonly name: string;
  readonly label: string;
  readonly type: string;
  readonly reference?: string;
  readonly maxLength?: number;
  readonly mandatory: boolean;
  readonly readOnly: boolean;
  readonly display: boolean;
  /** The table in the class chain that defines (or last overrides) the field. */
  readonly definedIn: string;
}

export interface TableSchema {
  readonly table: string;
  /** Class chain, the table first and the root last. */
  readonly hierarchy: readonly string[];
  readonly fields: readonly FieldInfo[];
  /** True when the dictionary has more rows than were read. */
  readonly truncated: boolean;
}

/** Reads a table's dictionary (and its parents' when `includeInherited`). */
export async function readTableSchema(
  ctx: ToolContext,
  tableArg: string,
  includeInherited = true,
): Promise<TableSchema> {
  const table = tableName(tableArg);
  const client = await ctx.instance.client();
  const hierarchy = await servicesFor(client).classifier.hierarchy(table);
  const names = includeInherited ? hierarchy : [table];
  const { records, total } = await listRecords(client, 'sys_dictionary', {
    query: `nameIN${names.join(',')}^elementISNOTEMPTY`,
    fields: [
      'name',
      'element',
      'column_label',
      'internal_type',
      'reference',
      'max_length',
      'mandatory',
      'read_only',
      'display',
    ],
    limit: limitsOf(ctx).maxRecords,
  });

  // A child's definition of a field overrides its parent's: keep the one nearest the table.
  const best = new Map<string, { rank: number; record: Record<string, unknown> }>();
  for (const r of records) {
    const element = text(r, 'element');
    const rank = names.indexOf(text(r, 'name'));
    if (element === '' || rank < 0) continue;
    const seen = best.get(element);
    if (seen === undefined || rank < seen.rank) best.set(element, { rank, record: r });
  }
  const fields = [...best.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, { record }]): FieldInfo => {
      const reference = text(record, 'reference');
      const maxLength = Number(text(record, 'max_length'));
      return {
        name,
        label: text(record, 'column_label'),
        type: text(record, 'internal_type'),
        ...(reference === '' ? {} : { reference }),
        ...(Number.isFinite(maxLength) && maxLength > 0 ? { maxLength } : {}),
        mandatory: flag(record, 'mandatory'),
        readOnly: flag(record, 'read_only'),
        display: flag(record, 'display'),
        definedIn: text(record, 'name'),
      };
    });
  return { table, hierarchy, fields, truncated: total !== undefined && total > records.length };
}

export interface LookupFields {
  /** The table has a `number` field. */
  readonly hasNumber: boolean;
  /** The dictionary's display field, else `name` when the table has one (ServiceNow's own default). */
  readonly displayField: string | undefined;
}

/** Which fields identify a record on `table`: its `number` and its dictionary display field. */
export async function lookupFields(ctx: ToolContext, tableArg: string): Promise<LookupFields> {
  const table = tableName(tableArg);
  const client = await ctx.instance.client();
  const chain = await servicesFor(client).classifier.hierarchy(table);
  const { records } = await listRecords(client, 'sys_dictionary', {
    query: `nameIN${chain.join(',')}^display=true^ORelement=number^ORelement=name`,
    fields: ['name', 'element', 'display'],
    limit: 100,
  });
  let hasNumber = false;
  let hasName = false;
  let displayField: string | undefined;
  let displayRank = Number.POSITIVE_INFINITY;
  for (const r of records) {
    const element = text(r, 'element');
    if (element === 'number') hasNumber = true;
    if (element === 'name') hasName = true;
    const rank = chain.indexOf(text(r, 'name'));
    if (flag(r, 'display') && rank >= 0 && rank < displayRank) {
      displayField = element;
      displayRank = rank;
    }
  }
  return { hasNumber, displayField: displayField ?? (hasName ? 'name' : undefined) };
}

export const tableSchema = defineTool({
  name: 'table_schema',
  title: 'Describe a table',
  description:
    'Describe a table: its fields (name, label, type, reference target, max length, mandatory, read-only, which table defines each) and its class hierarchy. Use it before querying or writing an unfamiliar table. Inherited fields are included by default.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    includeInherited: z
      .boolean()
      .optional()
      .describe('Include fields inherited from parent tables. Default true.'),
  }),
  handler: async (args, ctx) => {
    const schema = await readTableSchema(ctx, args.table, args.includeInherited ?? true);
    return {
      ...resultBase(ctx),
      table: schema.table,
      hierarchy: schema.hierarchy,
      fieldCount: schema.fields.length,
      ...(schema.truncated ? { truncated: true } : {}),
      fields: schema.fields,
    };
  },
});

export const tableFind = defineTool({
  name: 'table_find',
  title: 'Find tables',
  description:
    'Find tables by part of their name or label, e.g. "cmdb server". Returns name, label and parent table. Use it when you do not know the exact table name.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().min(1).max(100).describe('Part of a table name or label.'),
    limit: limitInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const value = freeTextQueryValue(args.text.trim(), 'text');
    if (value === '') throw new ValidationError('text', 'must not be empty');
    const { records, total } = await listRecords(client, 'sys_db_object', {
      query: `nameLIKE${value}^ORlabelLIKE${value}^ORDERBYname`,
      fields: ['name', 'label', 'super_class.name'],
      limit: resolveLimit(ctx, args.limit),
    });
    const tables = records.map((r) => ({
      name: text(r, 'name'),
      label: text(r, 'label'),
      extends: text(r, 'super_class.name') || null,
    }));
    return {
      ...resultBase(ctx),
      count: tables.length,
      ...(total !== undefined && total > tables.length ? { total } : {}),
      tables,
    };
  },
});
