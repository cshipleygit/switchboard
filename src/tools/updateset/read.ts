/**
 * Update-set read tools (SPEC §8.10): `update_set_list`, `update_set_get`,
 * `update_set_current_get` and `cicd_progress_get`.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { readCurrentUpdateSet, readUpdateSet, refOf } from '../../sn/update-set-guard.js';
import { apiUrl, statsUrl } from '../../sn/urls.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { queryRecords, resultBase } from '../generic/index.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { progressIdInput, progressOf, updateSetIdInput, PROGRESS_NOTE } from './common.js';

const SCOPE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const LIST_FIELDS = [
  'sys_id',
  'name',
  'state',
  'application',
  'is_default',
  'description',
  'sys_created_by',
  'sys_created_on',
  'sys_updated_on',
];
const CHANGE_FIELDS = ['name', 'type', 'target_name', 'action', 'sys_updated_on'];
const MAX_CHANGES = 50;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/** `application?`: a sys_scope sys_id, `global`, or a scope name such as x_acme_app. */
function applicationCondition(value: string): string {
  if (SYS_ID.test(value) || value === 'global') return `application=${value}`;
  if (!SCOPE_NAME.test(value)) {
    throw new ValidationError('application', 'must be a scope name (e.g. x_acme_app) or a sys_id');
  }
  return `application.scope=${value}`;
}

export const updateSetList = defineTool({
  name: 'update_set_list',
  title: 'List update sets',
  description:
    'List update sets, newest first. Filter by state (in progress, complete, ignore), application (scope name or sys_id) and text in the name or description. Returns sys_id, name, state, application and whether it is a Default set.',
  group: 'updateset',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    state: z
      .enum(['in progress', 'complete', 'ignore'])
      .optional()
      .describe('Only update sets in this state.'),
    application: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe('Application scope name (e.g. global, x_acme_app) or sys_scope sys_id.'),
    text: z.string().min(1).max(100).optional().describe('Text the name or description contains.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const textQuery =
      args.text === undefined
        ? ''
        : `${condition('name', 'LIKE', args.text)}^OR${condition('description', 'LIKE', args.text)}`;
    const query = joinAnd(
      textQuery,
      args.state === undefined ? '' : `state=${args.state}`,
      args.application === undefined ? '' : applicationCondition(args.application),
    );
    return queryRecords(ctx, {
      table: 'sys_update_set',
      query,
      orderBy: { field: 'sys_updated_on', desc: true },
      fields: args.fields ?? LIST_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
      includeTotal: true,
    });
  },
});

export const updateSetGet = defineTool({
  name: 'update_set_get',
  title: 'Get an update set and its changes',
  description:
    'Get one update set: its fields, the number of changes by type, and the 50 most recent changes (name, type, target, action, updated). Use update_set_list to find the sys_id.',
  group: 'updateset',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, id: updateSetIdInput }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const set = await readUpdateSet(client, args.id);
    const stats = await client.get<{ result?: unknown }>(
      statsUrl(client.origin, 'sys_update_xml', {
        sysparm_query: `update_set=${set.sysId}`,
        sysparm_count: true,
        sysparm_group_by: 'type',
      }),
    );
    const groups = Array.isArray(stats.body?.result) ? (stats.body.result as unknown[]) : [];
    const countsByType: Record<string, number> = {};
    let total = 0;
    for (const g of groups) {
      const o = (g ?? {}) as {
        stats?: { count?: unknown };
        groupby_fields?: Array<{ value?: unknown }>;
      };
      const n = Number(o.stats?.count ?? 0);
      const type = text(o.groupby_fields?.[0]?.value) || '(none)';
      if (!Number.isFinite(n)) continue;
      countsByType[type] = (countsByType[type] ?? 0) + n;
      total += n;
    }
    const changes = await listRecords(client, 'sys_update_xml', {
      query: `update_set=${set.sysId}^ORDERBYDESCsys_updated_on`,
      fields: CHANGE_FIELDS,
      limit: MAX_CHANGES,
    });
    return {
      ...resultBase(ctx),
      updateSet: set,
      changeCount: total,
      countsByType,
      changes: changes.records.map((r) =>
        Object.fromEntries(CHANGE_FIELDS.map((f) => [f, text(r[f])])),
      ),
      ...(total > changes.records.length ? { changesShown: changes.records.length } : {}),
    };
  },
});

export const updateSetCurrentGet = defineTool({
  name: 'update_set_current_get',
  title: 'Current update set',
  description:
    "The API identity's current update set and its application, from the user's preferences, plus the set remembered per application scope. With no choice the platform records changes in the Default set, which metadata writes refuse.",
  group: 'updateset',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput }),
  handler: async (_args, ctx) => {
    const client = await ctx.instance.client();
    const now = await readCurrentUpdateSet(client);
    const out: Record<string, unknown> = {
      ...resultBase(ctx),
      updateSet:
        now.current === null
          ? null
          : {
              ...refOf(now.current),
              state: now.current.state,
              isDefault: now.current.isDefault,
            },
      application: now.current?.application ?? null,
      byScope: now.byScope,
    };
    if (now.current === null) {
      out['reason'] = now.reason ?? 'none_chosen';
      const defaults = await listRecords(client, 'sys_update_set', {
        query: 'is_default=true^application=global',
        fields: ['sys_id', 'name'],
        limit: 1,
      });
      const d = defaults.records[0];
      out['effective'] =
        d === undefined
          ? null
          : { sysId: text(d['sys_id']), name: text(d['name']), isDefault: true };
    }
    out['metadataWritesAllowed'] =
      !ctx.instance.config.updateSet.requireNonDefault ||
      (now.current !== null && !now.current.isDefault && now.current.state === 'in progress');
    return out;
  },
});

export const cicdProgressGet = defineTool({
  name: 'cicd_progress_get',
  title: 'CI/CD operation progress',
  description:
    'Progress of a CI/CD operation (update set retrieve, preview, commit, back-out, test runs): status 0 Pending, 1 Running, 2 Successful, 3 Failed, 4 Canceled, with message, error, percent and result links. done is true once it has finished.',
  group: 'updateset',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput, progressId: progressIdInput }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const res = await client.get<{ result?: unknown }>(
      apiUrl(client.origin, 'sn_cicd', ['progress', args.progressId]),
      { kind: 'record' },
    );
    const progress = progressOf(res.body, res.status);
    if (progress.status === null) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a progress without a status', {
        httpStatus: res.status,
      });
    }
    return {
      ...resultBase(ctx),
      ...progress,
      progressId: progress.progressId || args.progressId,
      ...(progress.done ? {} : { next: PROGRESS_NOTE }),
    };
  },
});
