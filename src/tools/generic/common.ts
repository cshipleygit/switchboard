/**
 * Shared pieces of the generic read tools (SPEC §7.2, §7.4, §8): input schemas, the limits a call
 * runs under, password redaction and fitting a list into `limits.maxResultBytes`. Domain tools
 * (M12+) import these, so they stay free of anything specific to one tool.
 */
import * as z from 'zod/v4';
import type { ToolContext } from '../../server/define-tool.js';
import { clampLimit, type DisplayValueMode } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import { fitToSize, type ShapeOptions, type SnRecord } from '../../sn/shape.js';
import { SnError } from '../../sn/errors.js';
import { SYS_ID, TABLE_NAME, fieldList, tableName } from '../../validation/identifiers.js';

export const tableInput = z
  .string()
  .regex(TABLE_NAME, 'must be a table name such as incident')
  .describe('Table name, e.g. incident or cmdb_ci_server.');

export const sysIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .describe('The record sys_id (32 hex characters).');

export const limitInput = z
  .number()
  .int()
  .min(1)
  .optional()
  .describe('Maximum records to return. Defaults to the configured default, capped at maxRecords.');

export const offsetInput = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe('Records to skip (paging). Use nextOffset from the previous result.');

export const fieldsInput = z
  .array(z.string().max(160))
  .max(100)
  .optional()
  .describe('Field names to return (dot-walking allowed, e.g. caller_id.name). Default: all.');

export const displayValueInput = z
  .enum(['raw', 'display', 'both'])
  .optional()
  .describe(
    'raw = stored values, display = labels, both (default) = value and label when they differ.',
  );

export function displayMode(value: DisplayValueMode | undefined): DisplayValueMode {
  return value ?? 'both';
}

/** The limits a call runs under (config `limits`). */
export function limitsOf(ctx: ToolContext): ToolContext['runtime']['config']['limits'] {
  return ctx.runtime.config.limits;
}

export function resolveLimit(ctx: ToolContext, limit: number | undefined): number {
  const { defaultLimit, maxRecords } = limitsOf(ctx);
  return clampLimit(limit, defaultLimit, maxRecords);
}

/** Fields every result carries (SPEC §7.4). */
export function resultBase(ctx: ToolContext): { instance: string; environment: string } {
  return { instance: ctx.instance.alias, environment: ctx.instance.environment };
}

/** Validated `fields` (dot-walk allowed), or undefined for "all". */
export function validFields(fields: readonly string[] | undefined): string[] | undefined {
  return fields === undefined ? undefined : fieldList([...fields]);
}

/** Final segments treated as secrets in dot-walked paths, whose target table is not looked up. */
const SECRET_LEAVES = new Set(['user_password', 'password', 'password2', 'client_secret']);

/**
 * Fields whose value must never leave (SPEC §6.3: dictionary `password` and `password2`
 * fields). A dot-walked field is redacted when its last segment is a password field of this
 * table or one of a few well-known names; the walk's target table is not looked up, so this is
 * best effort for paths. Fails closed: when the dictionary can't be read the call fails.
 */
export async function secretFields(
  ctx: ToolContext,
  table: string,
  requested?: readonly string[],
): Promise<ReadonlySet<string>> {
  const client = await ctx.instance.client();
  const own = await servicesFor(client).classifier.passwordFields(tableName(table));
  const out = new Set(own);
  for (const field of requested ?? []) {
    const leaf = field.split('.').at(-1) as string;
    if (field.includes('.') && (own.has(leaf) || SECRET_LEAVES.has(leaf))) out.add(field);
  }
  return out;
}

export function shapeOptions(
  ctx: ToolContext,
  redactFields: ReadonlySet<string>,
  fullFields?: readonly string[],
): ShapeOptions {
  return {
    maxFieldChars: limitsOf(ctx).maxFieldChars,
    redactFields,
    ...(fullFields === undefined ? {} : { fullFields: new Set(fullFields) }),
  };
}

export interface FittedList {
  readonly records: SnRecord[];
  readonly truncated: boolean;
  /** Where the next page starts when records were dropped; otherwise `fallback`. */
  readonly nextOffset: number | undefined;
}

/**
 * Keeps as many leading records as fit `limits.maxResultBytes` together with `envelope`
 * (SPEC §7.4). When some are dropped, `truncated` is set and `nextOffset` points at the first
 * dropped record.
 */
export function fitList(
  ctx: ToolContext,
  records: readonly SnRecord[],
  envelope: SnRecord,
  offset: number,
  fallbackNext: number | undefined,
): FittedList {
  const fitted = fitToSize(records, envelope, limitsOf(ctx).maxResultBytes - 512);
  return {
    records: fitted.records,
    truncated: fitted.truncated,
    nextOffset: fitted.truncated ? offset + fitted.records.length : fallbackNext,
  };
}

export function unexpectedShape(status: number): SnError {
  return new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
    httpStatus: status,
  });
}
