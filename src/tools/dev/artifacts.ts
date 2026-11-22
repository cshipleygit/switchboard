/**
 * `dev_artifact_list`, `dev_artifact_get`, `dev_artifact_create` and `dev_artifact_update`
 * (SPEC §8.11). Writes are tier `elevated` (they hold code) and follow the update-set discipline
 * of SPEC §8.13 through `src/sn/update-set-guard.ts`: refuse the Default set, switch to
 * `updateSetId` when asked, write, then check where the change was recorded.
 */
import * as z from 'zod/v4';
import { assertTiers } from '../../permissions/tiers.js';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import {
  applyUpdateSetPlan,
  planUpdateSet,
  verifyLanding,
  type UpdateSetPlan,
} from '../../sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import {
  condition,
  freeTextQueryValue,
  joinAnd,
  validateEncodedQuery,
} from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import {
  displayValueInput,
  fieldsInput,
  limitInput,
  limitsOf,
  offsetInput,
  resultBase,
} from '../generic/common.js';
import { getRecord, queryRecords } from '../generic/index.js';
import {
  assertNoPasswordFields,
  changeLines,
  fieldMapInput,
  readExisting,
  writableFieldMap,
} from '../generic/write-common.js';
import { ARTIFACTS, ARTIFACT_TYPE_NAMES, type ArtifactDef } from './types.js';

const SCOPE_NAME = /^(global|[a-z][a-z0-9_]{0,39})$/;

const typeInput = z
  .enum(ARTIFACT_TYPE_NAMES)
  .describe(
    'Artifact type: script_include, business_rule, client_script, ui_action, ui_policy, ui_script, ui_page, scheduled_job, fix_script, acl, scripted_rest_api, scripted_rest_resource or widget.',
  );

const idInput = z
  .string()
  .min(1)
  .max(160)
  .describe('The artifact sys_id (32 hex characters) or its exact name.');

const updateSetIdInput = z
  .string()
  .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
  .optional()
  .describe(
    'An in-progress update set to make current first (also needs the write tier). Default: the current update set, which must not be the Default one.',
  );

const text = (v: unknown): string => (typeof v === 'string' ? v : '');
const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');

/** A sys_id passes through; a name is looked up exactly. `NOT_FOUND` / `REFERENCE_AMBIGUOUS`. */
export async function resolveArtifactId(
  ctx: ToolContext,
  def: ArtifactDef,
  input: string,
): Promise<string> {
  const value = input.trim();
  if (SYS_ID.test(value)) return value;
  const name = freeTextQueryValue(value, 'id');
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, def.table, {
    query: validateEncodedQuery(`${def.nameField}=${name}`, 'id').query,
    fields: ['sys_id', 'sys_scope.scope'],
    limit: 5,
  });
  const ids = records.map((r) => text(r['sys_id'])).filter((v) => SYS_ID.test(v));
  if (ids.length === 0) {
    throw new SnError('NOT_FOUND', `id: no ${def.type} is named "${name}"`);
  }
  if (ids.length > 1) {
    throw new SnError(
      'REFERENCE_AMBIGUOUS',
      `id: ${ids.length} ${def.type} records are named "${name}"`,
      {
        hint: 'Pass the sys_id of the one you mean (dev_artifact_list shows the scope of each).',
        data: {
          candidates: records.map((r) => ({
            sysId: text(r['sys_id']),
            scope: text(r['sys_scope.scope']),
          })),
        },
      },
    );
  }
  return ids[0] ?? '';
}

// ---------------------------------------------------------------------------
// dev_artifact_list

export const devArtifactList = defineTool({
  name: 'dev_artifact_list',
  title: 'List developer artifacts',
  description:
    'List artifacts of one type (script includes, business rules, client scripts, UI actions, UI policies, UI scripts, UI pages, scheduled jobs, fix scripts, ACLs, scripted REST, widgets). Script bodies are left out: use dev_artifact_get. text matches the name; scope is an application scope name.',
  group: 'dev',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    type: typeInput,
    text: z.string().max(200).optional().describe('Words in the artifact name.'),
    scope: z
      .string()
      .max(40)
      .optional()
      .describe('Only this application scope, e.g. global or x_acme_app.'),
    active: z.boolean().optional().describe('Only active (true) or inactive (false) artifacts.'),
    query: z
      .string()
      .max(4000)
      .optional()
      .describe('Extra encoded query, e.g. collection=incident. Combined with the other filters.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const def = ARTIFACTS[args.type];
    if (args.scope !== undefined && !SCOPE_NAME.test(args.scope)) {
      throw new ValidationError('scope', 'must be global or a scope name such as x_acme_app');
    }
    if (args.active !== undefined && !def.hasActive) {
      throw new ValidationError('active', `${def.type} records have no active field`);
    }
    const query = joinAnd(
      args.text === undefined || args.text.trim() === ''
        ? ''
        : condition(def.nameField, 'LIKE', args.text.trim(), 'text'),
      args.scope === undefined ? '' : `sys_scope.scope=${args.scope}`,
      args.active === undefined ? '' : `active=${String(args.active)}`,
      args.query === undefined || args.query.trim() === ''
        ? ''
        : validateEncodedQuery(args.query).query,
    );
    const rows = await queryRecords(ctx, {
      table: def.table,
      query,
      orderBy: { field: def.nameField },
      fields: args.fields ?? [
        'sys_id',
        def.nameField,
        ...(def.hasActive ? ['active'] : []),
        ...def.listFields,
        'sys_scope',
        'sys_updated_on',
      ],
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
    return { ...rows, type: def.type };
  },
});

// ---------------------------------------------------------------------------
// dev_artifact_get

/** Cuts the largest script fields so the whole result fits `limits.maxResultBytes`. */
function fitScripts(
  ctx: ToolContext,
  base: Record<string, unknown>,
  record: SnRecord,
  scriptFields: readonly string[],
): { record: SnRecord; truncatedFields: string[] } {
  const out: SnRecord = { ...record };
  const truncatedFields: string[] = [];
  const budget = limitsOf(ctx).maxResultBytes - 1024;
  const fields = scriptFields.filter((f) => typeof out[f] === 'string');
  for (const field of fields.sort((a, b) => text(out[b]).length - text(out[a]).length)) {
    const over = bytes({ ...base, record: out }) - budget;
    if (over <= 0) break;
    const value = text(out[field]);
    const marker = (n: number): string =>
      `${value.slice(0, n)}…[truncated ${value.length - n} chars]`;
    let keep = Math.max(0, value.length - over - 64);
    while (keep > 0 && bytes(marker(keep)) > bytes(value) - over) keep = Math.floor(keep * 0.9);
    out[field] = marker(keep);
    truncatedFields.push(field);
  }
  return { record: out, truncatedFields };
}

export const devArtifactGet = defineTool({
  name: 'dev_artifact_get',
  title: 'Get a developer artifact',
  description:
    'Get one artifact with its full script and body fields, by sys_id or exact name. Several records with the same name give REFERENCE_AMBIGUOUS (pass the sys_id). Script fields are cut only when the whole result would exceed the size limit (truncatedFields).',
  group: 'dev',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    type: typeInput,
    id: idInput,
  }),
  handler: async (args, ctx) => {
    const def = ARTIFACTS[args.type];
    const sysId = await resolveArtifactId(ctx, def, args.id);
    const record = await getRecord(ctx, {
      table: def.table,
      sysId,
      displayValue: 'both',
      fullFields: def.scriptFields,
    });
    const base = { ...resultBase(ctx), type: def.type, table: def.table, sysId };
    const fitted = fitScripts(ctx, base, record, def.scriptFields);
    return {
      ...base,
      scriptFields: def.scriptFields,
      ...(fitted.truncatedFields.length === 0 ? {} : { truncatedFields: fitted.truncatedFields }),
      record: fitted.record,
    };
  },
});

// ---------------------------------------------------------------------------
// Writes

/** Reads the update set (refuses the Default one); making another current needs `write`. */
export async function planFor(
  ctx: ToolContext,
  updateSetId: string | undefined,
): Promise<UpdateSetPlan> {
  const client = await ctx.instance.client();
  const plan = await planUpdateSet(client, {
    requireNonDefault: ctx.instance.config.updateSet.requireNonDefault,
    updateSetId,
  });
  // Making another update set current is itself a write (SPEC §8.13 item 2).
  if (plan.switchTo !== null) assertTiers(ctx.instance.tierState, ['write']);
  return plan;
}

const writeParams = (nameField: string): Record<string, string | boolean> => ({
  sysparm_fields: ['sys_id', nameField, 'sys_scope'].join(','),
  sysparm_exclude_reference_link: true,
});

/** The short record a write returns (never the script bodies). */
export function brief(
  nameField: string,
  body: { result?: unknown } | null,
): { sysId: string; name: string } {
  const r = body?.result;
  if (r === null || typeof r !== 'object' || Array.isArray(r)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape');
  }
  const rec = r as SnRecord;
  const id = text(rec['sys_id']);
  if (!SYS_ID.test(id)) {
    throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a record without a sys_id');
  }
  return { sysId: id, name: text(rec[nameField]) };
}

type Fields = Record<string, string | number | boolean | null>;

export const devArtifactCreate = defineTool({
  name: 'dev_artifact_create',
  title: 'Create a developer artifact',
  description:
    'Create an artifact (script include, business rule, widget, ...) in the current update set. Refused on the Default update set (DEFAULT_UPDATE_SET); reports where the change landed (UPDATE_SET_MISMATCH if elsewhere). fields: field name to value, e.g. name and script. Code runs on the instance.',
  group: 'dev',
  tier: 'elevated',
  inputSchema: z.object({
    instance: instanceInput,
    type: typeInput,
    fields: fieldMapInput,
    updateSetId: updateSetIdInput,
  }),
  summary: (args) => ({
    action: `Create a ${String(args['type'])}`,
    target: String(args['type']),
    changes: changeLines(args['fields'] as Fields),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const def = ARTIFACTS[args.type];
    const fields = writableFieldMap(args.fields, { allowScopeFields: true });
    if (Object.keys(fields).length === 0) {
      throw new ValidationError('fields', 'must name at least one field');
    }
    await assertNoPasswordFields(ctx, def.table, fields, { allowScopeFields: true });
    const plan = await planFor(ctx, args.updateSetId);
    const client = await ctx.instance.client();
    const switched = await applyUpdateSetPlan(client, plan);
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      tableUrl(client.origin, def.table, writeParams(def.nameField)),
      { body: { json: fields } },
    );
    const created = brief(def.nameField, res.body);
    const landing = await verifyLanding(client, def.table, created.sysId, plan);
    return {
      ...resultBase(ctx),
      type: def.type,
      table: def.table,
      ...created,
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
  },
});

export const devArtifactUpdate = defineTool({
  name: 'dev_artifact_update',
  title: 'Update a developer artifact',
  description:
    'Update the named fields of one artifact (by sys_id or exact name) in the current update set; other fields are left alone. Refused on the Default update set (DEFAULT_UPDATE_SET); reports where the change landed (UPDATE_SET_MISMATCH if elsewhere). Code runs on the instance.',
  group: 'dev',
  tier: 'elevated',
  inputSchema: z.object({
    instance: instanceInput,
    type: typeInput,
    id: idInput,
    fields: fieldMapInput,
    updateSetId: updateSetIdInput,
  }),
  summary: (args) => ({
    action: `Update a ${String(args['type'])}`,
    target: String(args['id']),
    changes: changeLines(args['fields'] as Fields),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const def = ARTIFACTS[args.type];
    const fields = writableFieldMap(args.fields, { allowScopeFields: true });
    if (Object.keys(fields).length === 0) {
      throw new ValidationError('fields', 'must name at least one field');
    }
    await assertNoPasswordFields(ctx, def.table, fields, { allowScopeFields: true });
    const sysId = await resolveArtifactId(ctx, def, args.id);
    await readExisting(ctx, def.table, sysId, ['sys_id']);
    const plan = await planFor(ctx, args.updateSetId);
    const client = await ctx.instance.client();
    const switched = await applyUpdateSetPlan(client, plan);
    const res = await client.request<{ result?: unknown } | null>(
      'PATCH',
      tableRecordUrl(client.origin, def.table, sysId, writeParams(def.nameField)),
      { kind: 'record', body: { json: fields } },
    );
    const updated = brief(def.nameField, res.body);
    const landing = await verifyLanding(client, def.table, sysId, plan);
    return {
      ...resultBase(ctx),
      type: def.type,
      table: def.table,
      ...updated,
      fieldsChanged: Object.keys(fields),
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
  },
});
