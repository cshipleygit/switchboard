/**
 * Pieces shared by the task-table domain tools (incident and problem now; change, catalog
 * requests later): record ids by sys_id or number, reference and choice inputs resolved through
 * `sn/references.ts` and `sn/choices.ts`, a validated field body, and POST/PATCH on the Table API.
 */
import * as z from 'zod/v4';
import type { ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { resolveReference, type ReferenceTarget } from '../../sn/references.js';
import { servicesFor } from '../../sn/services.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { ValidationError } from '../../validation/errors.js';
import { validateFieldMap, assertWritableFields, type FieldMap } from '../../validation/fields.js';
import { RECORD_NUMBER, SYS_ID, tableName } from '../../validation/identifiers.js';
import { secretFields, shapeOptions } from '../generic/index.js';

/** Fields that identify a written record in a tool result. */
const WRITE_RESULT_FIELDS = 'sys_id,number,short_description,state,priority,assignment_group';

export const idInput = z
  .string()
  .min(1)
  .max(40)
  .describe('The record sys_id (32 hex characters) or its number, e.g. INC0010001.');

/** .optional() drops a description set before it, so set it again on the wrapper. */
export function optionalOf<T extends z.ZodType>(schema: T): z.ZodOptional<T> {
  return schema.optional().describe(schema.description ?? '');
}

export const impactUrgencyInput = (what: string) =>
  z.number().int().min(1).max(3).describe(`${what}: 1 (high), 2 (medium) or 3 (low).`);

export const extraFieldsInput = z
  .record(z.string().max(80), z.union([z.string().max(10_000), z.number(), z.boolean()]))
  .optional()
  .describe(
    'Other fields to set, as field name to value (e.g. {"u_site": "HQ"}). Reference fields take a sys_id. System (sys_*) and password fields are refused.',
  );

export const USER_REFERENCE: ReferenceTarget = {
  table: 'sys_user',
  matchFields: ['user_name', 'email', 'name'],
  displayField: 'name',
};
export const GROUP_REFERENCE: ReferenceTarget = { table: 'sys_user_group', matchFields: ['name'] };
export const CI_REFERENCE: ReferenceTarget = { table: 'cmdb_ci', matchFields: ['name'] };

/**
 * A sys_id passes through; a record number (e.g. INC0010001) is looked up on `table`.
 * `NOT_FOUND` when no record has the number.
 */
export async function resolveRecordId(
  ctx: ToolContext,
  table: string,
  input: string,
  argument = 'id',
): Promise<string> {
  const value = input.trim();
  if (SYS_ID.test(value)) return value;
  const number = value.toUpperCase();
  if (!RECORD_NUMBER.test(number)) {
    throw new ValidationError(argument, 'must be a sys_id or a record number such as INC0010001');
  }
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, tableName(table), {
    query: `number=${number}`,
    fields: ['sys_id'],
    limit: 1,
  });
  const found = records[0]?.['sys_id'];
  if (typeof found !== 'string' || !SYS_ID.test(found)) {
    throw new SnError('NOT_FOUND', `${argument}: no ${table} record has number ${number}`);
  }
  return found;
}

/** Reference inputs of a create/update call (display names or sys_ids). */
export interface TaskReferences {
  readonly caller?: string | undefined;
  readonly assignmentGroup?: string | undefined;
  readonly assignedTo?: string | undefined;
  readonly cmdbCi?: string | undefined;
}

/** The plain-value inputs of a create/update call. */
export interface TaskValues {
  readonly shortDescription?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: string | undefined;
  readonly subcategory?: string | undefined;
  readonly impact?: number | undefined;
  readonly urgency?: number | undefined;
  /** A state label, mapped to the stored value through `sys_choice`. */
  readonly state?: string | undefined;
  readonly extraFields?: Readonly<Record<string, string | number | boolean>> | undefined;
}

/**
 * Builds the field body for a write: labels become choice values, references become sys_ids,
 * `extraFields` are checked against SPEC Â§6.4. Named inputs win over `extraFields`.
 */
export async function buildTaskBody(
  ctx: ToolContext,
  table: string,
  values: TaskValues & TaskReferences,
): Promise<FieldMap> {
  const client = await ctx.instance.client();
  const { classifier, choices } = servicesFor(client);
  const body: FieldMap = {};

  if (values.extraFields !== undefined && Object.keys(values.extraFields).length > 0) {
    const extra = validateFieldMap(values.extraFields, 'extraFields');
    assertWritableFields(extra, 'extraFields', {
      passwordFields: await classifier.passwordFields(tableName(table)),
    });
    Object.assign(body, extra);
  }

  const references: Array<[string, ReferenceTarget, string | undefined, string]> = [
    ['caller_id', USER_REFERENCE, values.caller, 'caller'],
    ['assignment_group', GROUP_REFERENCE, values.assignmentGroup, 'assignmentGroup'],
    ['assigned_to', USER_REFERENCE, values.assignedTo, 'assignedTo'],
    ['cmdb_ci', CI_REFERENCE, values.cmdbCi, 'cmdbCi'],
  ];
  for (const [field, target, input, argument] of references) {
    if (input === undefined) continue;
    body[field] = (await resolveReference(client, target, input, argument)).sysId;
  }

  if (values.state !== undefined) {
    body['state'] = await choices.resolve(table, 'state', values.state);
  }
  if (values.shortDescription !== undefined) body['short_description'] = values.shortDescription;
  if (values.description !== undefined) body['description'] = values.description;
  if (values.category !== undefined) body['category'] = values.category;
  if (values.subcategory !== undefined) body['subcategory'] = values.subcategory;
  if (values.impact !== undefined) body['impact'] = String(values.impact);
  if (values.urgency !== undefined) body['urgency'] = String(values.urgency);
  return body;
}

/** Common to a write result: the written record, shaped, with display values. */
export interface WriteResult {
  readonly record: SnRecord;
}

/**
 * POSTs (no `sysId`) or PATCHes one record and returns the shaped result. A timeout comes back
 * as `TIMEOUT_UNKNOWN_OUTCOME`, never retried (the client enforces it).
 */
export async function writeRecord(
  ctx: ToolContext,
  table: string,
  sysId: string | undefined,
  body: FieldMap,
): Promise<WriteResult> {
  const t = tableName(table);
  const client = await ctx.instance.client();
  const params = {
    sysparm_fields: WRITE_RESULT_FIELDS,
    sysparm_display_value: 'all',
    sysparm_exclude_reference_link: true,
  };
  const res =
    sysId === undefined
      ? await client.request<{ result?: unknown }>('POST', tableUrl(client.origin, t, params), {
          kind: 'collection',
          body: { json: body },
        })
      : await client.request<{ result?: unknown }>(
          'PATCH',
          tableRecordUrl(client.origin, t, sysId, params),
          { kind: 'record', body: { json: body } },
        );
  const record = res.body?.result;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
      httpStatus: res.status,
    });
  }
  const redact = await secretFields(ctx, t);
  return { record: shapeRecord(record as SnRecord, shapeOptions(ctx, redact)) };
}

/** One line per field for a confirmation summary: names only, never values (SPEC Â§12.2). */
export function changeLines(names: readonly string[]): string[] {
  return names.map((n) => `sets ${n}`);
}

/** Field names a create/update call sets, for its confirmation summary. */
export function touchedFields(values: TaskValues & TaskReferences): string[] {
  const out: string[] = [];
  if (values.shortDescription !== undefined) out.push('short_description');
  if (values.description !== undefined) out.push('description');
  if (values.caller !== undefined) out.push('caller_id');
  if (values.category !== undefined) out.push('category');
  if (values.subcategory !== undefined) out.push('subcategory');
  if (values.impact !== undefined) out.push('impact');
  if (values.urgency !== undefined) out.push('urgency');
  if (values.assignmentGroup !== undefined) out.push('assignment_group');
  if (values.assignedTo !== undefined) out.push('assigned_to');
  if (values.cmdbCi !== undefined) out.push('cmdb_ci');
  if (values.state !== undefined) out.push('state');
  out.push(...Object.keys(values.extraFields ?? {}));
  return out;
}
