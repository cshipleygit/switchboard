/**
 * `table_create`, `table_update` and `table_delete` (SPEC §8.2). The tier comes from the target
 * table (SPEC §6.3), checked before anything is written. Order per call: validate the input,
 * classify the table (denylist, tiers), refuse password fields, plan the update set for
 * `sys_metadata` targets (SPEC §8.13: refuse the Default set), ask for confirmation where needed,
 * make `updateSetId` current when asked, write, then check where the change was recorded.
 */
import * as z from 'zod/v4';
import type { Tier } from '../../config/schema.js';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import type { ClassifyContext } from '../../permissions/classifier.js';
import {
  applyUpdateSetPlan,
  isMetadataTable,
  planUpdateSet,
  verifyLanding,
  type UpdateSetPlan,
} from '../../sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID, sysId, tableName } from '../../validation/identifiers.js';
import { resultBase, sysIdInput, tableInput } from './common.js';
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

const updateSetIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .optional()
  .describe(
    'Only for tables that extend sys_metadata: an in-progress update set to make current first (also needs the write tier).',
  );

/** For `sys_metadata` targets: the update-set plan (refuses the Default set). Before the gate. */
async function updateSetPlanFor(
  ctx: ToolContext,
  table: string,
  updateSetId: string | undefined,
): Promise<UpdateSetPlan | undefined> {
  const client = await ctx.instance.client();
  if (!(await isMetadataTable(client, table))) {
    if (updateSetId !== undefined) {
      throw new ValidationError('updateSetId', 'applies only to tables that extend sys_metadata');
    }
    return undefined;
  }
  return planUpdateSet(client, {
    requireNonDefault: ctx.instance.config.updateSet.requireNonDefault,
    updateSetId,
  });
}

/** Making another update set current is itself a write (SPEC §8.13 item 2). */
function tiersFor(tiers: readonly Tier[], plan: UpdateSetPlan | undefined): readonly Tier[] {
  if (plan === undefined || plan.switchTo === null || tiers.includes('write')) return tiers;
  return [...tiers, 'write'];
}

function switchLines(plan: UpdateSetPlan | undefined): string[] {
  return plan === undefined || plan.switchTo === null
    ? []
    : [`current update set → ${plan.switchTo.name}`];
}

type Switched = Awaited<ReturnType<typeof applyUpdateSetPlan>>;

/** After the gate: make the planned set current, if any. */
async function switchFor(ctx: ToolContext, plan: UpdateSetPlan | undefined): Promise<Switched> {
  return plan === undefined ? undefined : applyUpdateSetPlan(await ctx.instance.client(), plan);
}

/** After the write: where it was recorded (SPEC §8.13 items 3 and 4). */
async function landingFor(
  ctx: ToolContext,
  table: string,
  id: string,
  plan: UpdateSetPlan | undefined,
  switched: Switched,
): Promise<Record<string, unknown>> {
  if (plan === undefined) return {};
  const landing = await verifyLanding(await ctx.instance.client(), table, id, plan);
  return { ...landing, ...(switched === undefined ? {} : { updateSetSwitched: switched }) };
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
    updateSetId: updateSetIdInput,
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const fields = writableFieldMap(args.fields);
    const context: ClassifyContext =
      table === VARIABLE_VALUE_TABLE ? { variableValueDocument: documentOf(fields) ?? '' } : {};
    const target = await classifyTarget(ctx, table, context);
    const passwords = await assertNoPasswordFields(ctx, table, fields);
    const plan = await updateSetPlanFor(ctx, table, args.updateSetId);

    const stop = ctx.gate({
      tiers: tiersFor(target.tiers, plan),
      summary: summaryOf({
        action: 'Create a record',
        target: `table ${table}`,
        changes: [...switchLines(plan), ...changeLines(fields)],
        irreversible: false,
      }),
    });
    if (stop !== undefined) return stop;

    const switched = await switchFor(ctx, plan);
    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      tableUrl(client.origin, table, writeResponseParams(Object.keys(fields))),
      { body: { json: fields } },
    );
    const record = shapedWriteResult(ctx, res.body, res.status, passwords);
    const newId = sysIdOf(record);
    const landing =
      typeof newId === 'string' && SYS_ID.test(newId)
        ? await landingFor(ctx, table, newId, plan, switched)
        : {};
    return {
      ...resultBase(ctx),
      table,
      sysId: newId,
      tier: target.tiers.join('+'),
      ...landing,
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
    updateSetId: updateSetIdInput,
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
    const plan = await updateSetPlanFor(ctx, table, args.updateSetId);

    const stop = ctx.gate({
      tiers: tiersFor(target.tiers, plan),
      summary: summaryOf({
        action: 'Update a record',
        target: `${table} ${id}`,
        changes: [...switchLines(plan), ...changeLines(fields)],
        irreversible: false,
      }),
    });
    if (stop !== undefined) return stop;

    const switched = await switchFor(ctx, plan);
    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown } | null>(
      'PATCH',
      tableRecordUrl(client.origin, table, id, writeResponseParams(Object.keys(fields))),
      { kind: 'record', body: { json: fields } },
    );
    const record = shapedWriteResult(ctx, res.body, res.status, passwords);
    const landing = await landingFor(ctx, table, id, plan, switched);
    return {
      ...resultBase(ctx),
      table,
      sysId: id,
      tier: target.tiers.join('+'),
      ...landing,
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
    updateSetId: updateSetIdInput,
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
    const plan = await updateSetPlanFor(ctx, table, args.updateSetId);
    const label = recordLabel(existing, passwords);

    const stop = ctx.gate({
      tiers: tiersFor(target.tiers, plan),
      alwaysConfirm: true,
      summary: summaryOf({
        action: 'Delete a record',
        target: `${table} ${label === undefined ? id : `${label} (${id})`}`,
        changes: switchLines(plan),
        irreversible: true,
      }),
    });
    if (stop !== undefined) return stop;

    const switched = await switchFor(ctx, plan);
    const client = await ctx.instance.client();
    await client.request('DELETE', tableRecordUrl(client.origin, table, id), { kind: 'record' });
    const landing = await landingFor(ctx, table, id, plan, switched);
    return {
      ...resultBase(ctx),
      table,
      sysId: id,
      deleted: true,
      tier: target.tiers.join('+'),
      ...landing,
    };
  },
});
