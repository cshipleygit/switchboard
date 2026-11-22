/**
 * `table_create`, `table_update` and `table_delete` (SPEC §8.2). The tier comes from the target
 * table (SPEC §6.3), checked before anything is written. Order per call: validate the input,
 * classify the table (denylist, tiers), refuse password fields, check the update set for
 * `sys_metadata` targets (SPEC §8.13, stub), ask for confirmation where needed, then write.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import type { ClassifyContext } from '../../permissions/classifier.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { sysId, tableName } from '../../validation/identifiers.js';
import { resultBase, sysIdInput, tableInput } from './common.js';
import {
  isMetadataTable,
  requireNonDefaultUpdateSet,
  type UpdateSetRef,
} from './update-set-hook.js';
import {
  assertNoPasswordFields,
  changeLines,
  classifyTarget,
  fieldMapInput,
  passwordFieldsOf,
  readExisting,
  recordLabel,
  shapedWriteResult,
  summaryOf,
  sysIdOf,
  writableFieldMap,
  writeResponseParams,
} from './write-common.js';

const VARIABLE_VALUE_TABLE = 'sys_variable_value';

/** For `sys_metadata` targets: the current update set (refuses the Default set). */
async function updateSetFor(
  ctx: ToolContext,
  table: string,
): Promise<{ updateSet: UpdateSetRef } | Record<string, never>> {
  if (!(await isMetadataTable(ctx, table))) return {};
  return { updateSet: await requireNonDefaultUpdateSet(ctx) };
}

const LABEL_FIELDS = ['sys_id', 'number', 'name', 'short_description'];

async function variableValueDocument(ctx: ToolContext, id: string): Promise<string> {
  return documentOf(await readExisting(ctx, VARIABLE_VALUE_TABLE, id, ['document'])) ?? '';
}

function documentOf(fields: Readonly<Record<string, unknown>>): string | undefined {
  const v = fields['document'];
  return typeof v === 'string' ? v : undefined;
}

export const tableCreate = defineTool({
  name: 'table_create',
  title: 'Create a record',
  description:
    'Create a record in any table the configured tiers allow (the tier depends on the table). Values are stored values: choice values and sys_ids, not labels. Returns the new sys_id, the number if any, and the fields set. Tables that hold credentials or the schema are never writable.',
  group: 'generic_write',
  tier: 'by_table',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    fields: fieldMapInput,
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const fields = writableFieldMap(args.fields);
    const context: ClassifyContext =
      table === VARIABLE_VALUE_TABLE ? { variableValueDocument: documentOf(fields) ?? '' } : {};
    const target = await classifyTarget(ctx, table, context);
    const passwords = await assertNoPasswordFields(ctx, table, fields);
    const updateSet = await updateSetFor(ctx, table);

    const stop = ctx.gate({
      tiers: target.tiers,
      summary: summaryOf({
        action: 'Create a record',
        target: `table ${table}`,
        changes: changeLines(fields),
        irreversible: false,
      }),
    });
    if (stop !== undefined) return stop;

    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      tableUrl(client.origin, table, writeResponseParams(Object.keys(fields))),
      { body: { json: fields } },
    );
    const record = shapedWriteResult(ctx, res.body, res.status, passwords);
    return {
      ...resultBase(ctx),
      table,
      sysId: sysIdOf(record),
      tier: target.tiers.join('+'),
      ...updateSet,
      record,
    };
  },
});

export const tableUpdate = defineTool({
  name: 'table_update',
  title: 'Update a record',
  description:
    'Update the named fields of one record (table + sys_id); other fields are left alone. Values are stored values: choice values and sys_ids, not labels. The tier depends on the table. System fields (including sys_class_name) and password fields are refused.',
  group: 'generic_write',
  tier: 'by_table',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    sysId: sysIdInput,
    fields: fieldMapInput,
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const id = sysId(args.sysId, 'sysId');
    const fields = writableFieldMap(args.fields);

    let context: ClassifyContext = {};
    if (table === VARIABLE_VALUE_TABLE) {
      // The row is ATF only when it is an ATF step input before and after the change.
      const existing = await variableValueDocument(ctx, id);
      const next = documentOf(fields) ?? existing;
      context = { variableValueDocument: next === existing ? existing : '' };
    }
    const target = await classifyTarget(ctx, table, context);
    const passwords = await assertNoPasswordFields(ctx, table, fields);
    const updateSet = await updateSetFor(ctx, table);

    const stop = ctx.gate({
      tiers: target.tiers,
      summary: summaryOf({
        action: 'Update a record',
        target: `${table} ${id}`,
        changes: changeLines(fields),
        irreversible: false,
      }),
    });
    if (stop !== undefined) return stop;

    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown } | null>(
      'PATCH',
      tableRecordUrl(client.origin, table, id, writeResponseParams(Object.keys(fields))),
      { kind: 'record', body: { json: fields } },
    );
    const record = shapedWriteResult(ctx, res.body, res.status, passwords);
    return {
      ...resultBase(ctx),
      table,
      sysId: id,
      tier: target.tiers.join('+'),
      ...updateSet,
      record,
    };
  },
});

export const tableDelete = defineTool({
  name: 'table_delete',
  title: 'Delete a record',
  description:
    'Delete one record (table + sys_id). The tier depends on the table. Deleting can cascade to related records by the instance rules and cannot be undone from switchboard.',
  group: 'generic_write',
  tier: 'by_table',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    sysId: sysIdInput,
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const id = sysId(args.sysId, 'sysId');
    // sys_variable_value is classified by the row's document, so that row is read first.
    const document = table === VARIABLE_VALUE_TABLE ? await variableValueDocument(ctx, id) : '';
    const target = await classifyTarget(
      ctx,
      table,
      table === VARIABLE_VALUE_TABLE ? { variableValueDocument: document } : {},
    );
    // NOT_FOUND before asking, and a name for the summary (never a password field).
    const existing = await readExisting(ctx, table, id, LABEL_FIELDS);
    const passwords = await passwordFieldsOf(ctx, table);
    const updateSet = await updateSetFor(ctx, table);
    const label = recordLabel(existing, passwords);

    const stop = ctx.gate({
      tiers: target.tiers,
      alwaysConfirm: true,
      summary: summaryOf({
        action: 'Delete a record',
        target: `${table} ${label === undefined ? id : `${label} (${id})`}`,
        irreversible: true,
      }),
    });
    if (stop !== undefined) return stop;

    const client = await ctx.instance.client();
    await client.request('DELETE', tableRecordUrl(client.origin, table, id), { kind: 'record' });
    return {
      ...resultBase(ctx),
      table,
      sysId: id,
      deleted: true,
      tier: target.tiers.join('+'),
      ...updateSet,
    };
  },
});
