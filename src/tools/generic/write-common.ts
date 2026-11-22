/**
 * Shared pieces of the generic write tools (SPEC §6.3, §6.4, §10.3): the field-map input,
 * classifying the target table into the tiers a call needs, the field rules, the confirmation
 * summary lines and reading the record a write acts on.
 */
import * as z from 'zod/v4';
import type { Tier } from '../../config/schema.js';
import type { SummaryParts, ToolContext } from '../../server/define-tool.js';
import {
  deniedTableError,
  type ClassifyContext,
  type TableClassification,
} from '../../permissions/classifier.js';
import { assertTiers } from '../../permissions/tiers.js';
import { SnError } from '../../sn/errors.js';
import { displayValueParam } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { tableRecordUrl } from '../../sn/urls.js';
import {
  MAX_SCRIPT_VALUE_CHARS,
  assertWritableFields,
  validateFieldMap,
  type FieldMap,
} from '../../validation/fields.js';
import { shapeOptions, unexpectedShape } from './common.js';

export const fieldMapInput = z
  .record(
    z.string().max(80),
    z.union([z.string().max(MAX_SCRIPT_VALUE_CHARS), z.number(), z.boolean(), z.null()]),
  )
  .describe(
    'Field name → stored value (choice values, sys_ids for references), e.g. {"short_description": "Printer jam", "urgency": "2"}. System (sys_*) and password fields are refused.',
  );

/**
 * Fields allowed the 100,000-character script limit (SPEC §10.3) instead of 10,000. Decided by
 * name, without a dictionary read: script fields on the platform carry "script" as a part of their name
 * (`script`, `client_script`, `script_true`, …), plus a few markup fields of widgets and pages.
 */
/** `script` as a whole name part: `script`, `client_script`, `script_true`, not `description`. */
const SCRIPT_NAME = /(^|_)script(_|$)/;
const LONG_TEXT_FIELDS: ReadonlySet<string> = new Set(['css', 'html', 'template', 'xml']);

function scriptFieldsOf(raw: Readonly<Record<string, unknown>>): Set<string> {
  return new Set(Object.keys(raw).filter((k) => SCRIPT_NAME.test(k) || LONG_TEXT_FIELDS.has(k)));
}

/** Validates the `fields` map (SPEC §10.3) and the system-field rules (§6.4). No network. */
export function writableFieldMap(
  raw: Readonly<Record<string, unknown>>,
  options: { readonly allowScopeFields?: boolean } = {},
): FieldMap {
  const fields = validateFieldMap(raw, 'fields', { scriptFields: scriptFieldsOf(raw) });
  assertWritableFields(fields, 'fields', options);
  return fields;
}

/** The table's password/password2 fields, including inherited ones. Throws when unreadable. */
export async function passwordFieldsOf(
  ctx: ToolContext,
  table: string,
): Promise<ReadonlySet<string>> {
  const client = await ctx.instance.client();
  return servicesFor(client).classifier.passwordFields(table);
}

/** Refuses password/password2 fields of the table (SPEC §6.3 item 1). Fails closed. */
export async function assertNoPasswordFields(
  ctx: ToolContext,
  table: string,
  fields: FieldMap,
  options: { readonly allowScopeFields?: boolean } = {},
): Promise<ReadonlySet<string>> {
  const passwords = await passwordFieldsOf(ctx, table);
  assertWritableFields(fields, 'fields', { ...options, passwordFields: passwords });
  return passwords;
}

export interface WriteTarget {
  readonly table: string;
  readonly classification: TableClassification;
  /** Every tier the call needs. */
  readonly tiers: readonly Tier[];
}

/**
 * The tiers a generic write to `classification` needs. ATF tables also need `elevated`: a
 * generic write can't tell whether a step, step input or step config runs script (SPEC §6.1),
 * so it fails closed; the ATF tools (M20) make that distinction.
 */
export function tiersFor(classification: TableClassification): readonly Tier[] {
  if (classification.tier === 'denied') throw deniedTableError(classification);
  return classification.tier === 'atf' ? ['atf', 'elevated'] : [classification.tier];
}

/**
 * Classifies the target table (SPEC §6.3) and checks the tiers before any further request:
 * `TIER_DISABLED` (denylist or a tier that is off) or `PRODUCTION_BLOCKED`.
 */
export async function classifyTarget(
  ctx: ToolContext,
  table: string,
  context: ClassifyContext = {},
): Promise<WriteTarget> {
  const client = await ctx.instance.client();
  const classification = await servicesFor(client).classifier.classify(table, context);
  const tiers = tiersFor(classification);
  assertTiers(ctx.instance.tierState, tiers);
  return { table: classification.table, classification, tiers };
}

const MAX_VALUE_PREVIEW = 120;

function preview(value: unknown): string {
  const text = typeof value === 'string' ? JSON.stringify(value) : String(value);
  return text.length > MAX_VALUE_PREVIEW ? `${text.slice(0, MAX_VALUE_PREVIEW)}…` : text;
}

/** One summary line per field (`field → value`). */
export function changeLines(fields: FieldMap): string[] {
  return Object.entries(fields).map(([k, v]) => `${k} → ${preview(v)}`);
}

export function summaryOf(parts: SummaryParts): () => SummaryParts {
  return () => parts;
}

/** Reads raw values of `fields` on one record. `NOT_FOUND` when it doesn't exist. */
export async function readExisting(
  ctx: ToolContext,
  table: string,
  sysId: string,
  fields: readonly string[],
): Promise<SnRecord> {
  const client = await ctx.instance.client();
  const res = await client.get<{ result?: unknown }>(
    tableRecordUrl(client.origin, table, sysId, {
      sysparm_fields: fields.join(','),
      sysparm_exclude_reference_link: true,
    }),
    { kind: 'record' },
  );
  const record = res.body?.result;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw unexpectedShape(res.status);
  }
  return record as SnRecord;
}

/** A short name for a record in a confirmation summary: number, name or short description. */
export function recordLabel(record: SnRecord, passwords: ReadonlySet<string>): string | undefined {
  for (const key of ['number', 'name', 'short_description']) {
    if (passwords.has(key)) continue;
    const v = record[key];
    if (typeof v === 'string' && v !== '') return v;
  }
  return undefined;
}

/** Query parameters for a write whose response returns `fields` as value/display pairs. */
export function writeResponseParams(fields: readonly string[]): Record<string, string | boolean> {
  return {
    sysparm_fields: ['sys_id', 'number', ...fields.filter((f) => f !== 'number')].join(','),
    sysparm_display_value: displayValueParam('both'),
    sysparm_exclude_reference_link: true,
  };
}

/** The record a write returned, shaped like reads (password fields redacted). */
export function shapedWriteResult(
  ctx: ToolContext,
  body: { result?: unknown } | null,
  status: number,
  passwords: ReadonlySet<string>,
): SnRecord {
  const record = body?.result;
  if (record === null || typeof record !== 'object' || Array.isArray(record)) {
    throw unexpectedShape(status);
  }
  return shapeRecord(record as SnRecord, shapeOptions(ctx, passwords));
}

/** The record's sys_id from a shaped write result. */
export function sysIdOf(record: SnRecord): string {
  const v = record['sys_id'];
  if (typeof v === 'string') return v;
  if (v !== null && typeof v === 'object' && typeof (v as { value?: unknown }).value === 'string') {
    return (v as { value: string }).value;
  }
  throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a record without a sys_id');
}
