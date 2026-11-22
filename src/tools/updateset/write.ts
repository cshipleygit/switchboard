/**
 * Update-set write tools (SPEC §8.10): create, make current and complete (tier `write`), and the
 * CI/CD Update Set API operations retrieve, preview, commit and back-out (tier `elevated`; commit
 * and back-out always ask for confirmation). The CI/CD operations start work on the instance and
 * return a progress id for `cicd_progress_get`; they are never retried.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import {
  readCurrentUpdateSet,
  readUpdateSet,
  refOf,
  setCurrentUpdateSet,
  type UpdateSetInfo,
} from '../../sn/update-set-guard.js';
import { apiUrl, tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { freeTextQueryValue } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { resultBase } from '../generic/index.js';
import { cicdPost, PROGRESS_NOTE, updateSetIdInput, type Progress } from './common.js';

const SCOPE_NAME = /^[a-z][a-z0-9_]{0,39}$/;
const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function started(ctx: ToolContext, progress: Progress): Record<string, unknown> {
  return { ...resultBase(ctx), ...progress, next: PROGRESS_NOTE };
}

// ---------------------------------------------------------------------------
// update_set_create

/** `scope?`: `global`, a scope name, or a sys_scope sys_id. */
function scopeOf(value: string | undefined): { kind: 'sys_id' | 'scope'; value: string } {
  const v = value ?? 'global';
  if (SYS_ID.test(v)) return { kind: 'sys_id', value: v };
  if (v === 'global' || SCOPE_NAME.test(v)) return { kind: 'scope', value: v };
  throw new ValidationError('scope', 'must be global, a scope name (e.g. x_acme_app) or a sys_id');
}

async function scopeSysId(
  client: SnClient,
  scope: { kind: string; value: string },
): Promise<string> {
  if (scope.kind === 'sys_id' || scope.value === 'global') return scope.value;
  const { records } = await listRecords(client, 'sys_scope', {
    query: `scope=${scope.value}`,
    fields: ['sys_id'],
    limit: 2,
  });
  const id = text(records[0]?.['sys_id']);
  if (records.length !== 1 || !SYS_ID.test(id)) {
    throw new SnError('NOT_FOUND', `scope: no application scope named ${scope.value}`);
  }
  return id;
}

/** The new set's sys_id from a CI/CD create answer, if it carries one. */
function createdId(body: unknown): string | undefined {
  const result = (body as { result?: unknown } | null | undefined)?.result;
  if (result === null || typeof result !== 'object') return undefined;
  const r = result as Record<string, unknown>;
  for (const key of ['update_set_id', 'sys_id']) {
    const v = text(r[key]);
    if (SYS_ID.test(v)) return v;
  }
  return undefined;
}

async function newestByName(client: SnClient, name: string): Promise<string> {
  const { records } = await listRecords(client, 'sys_update_set', {
    query: `name=${name}^ORDERBYDESCsys_created_on`,
    fields: ['sys_id'],
    limit: 1,
  });
  const id = text(records[0]?.['sys_id']);
  if (!SYS_ID.test(id)) {
    throw new SnError('SN_UNAVAILABLE', 'The update set was created but could not be read back');
  }
  return id;
}

export const updateSetCreate = defineTool({
  name: 'update_set_create',
  title: 'Create an update set',
  description:
    'Create an update set (state in progress) in an application scope (default global), through the CI/CD API or, when that is refused, the Table API. It is not made current: use update_set_set_current next.',
  group: 'updateset',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    name: z.string().min(1).max(80).describe('Name of the new update set.'),
    description: z.string().max(4000).optional().describe('What the update set is for.'),
    scope: z
      .string()
      .min(1)
      .max(40)
      .optional()
      .describe('Application scope name (e.g. x_acme_app) or sys_scope sys_id. Default global.'),
  }),
  summary: (args) => ({
    action: 'Create an update set',
    target: `update set "${String(args['name'])}" in scope ${String(args['scope'] ?? 'global')}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const name = freeTextQueryValue(args.name, 'name');
    const scope = scopeOf(args.scope);
    const client = await ctx.instance.client();
    let id: string;
    let via: 'cicd' | 'table' = 'cicd';
    try {
      const res = await client.request<{ result?: unknown }>(
        'POST',
        apiUrl(client.origin, 'sn_cicd', ['update_set', 'create'], {
          update_set_name: name,
          description: args.description,
          [scope.kind]: scope.value,
        }),
        { kind: 'plugin' },
      );
      id = createdId(res.body) ?? (await newestByName(client, name));
    } catch (err) {
      if (
        !(err instanceof SnError) ||
        (err.code !== 'SN_FORBIDDEN' && err.code !== 'SN_API_UNAVAILABLE')
      ) {
        throw err;
      }
      via = 'table';
      const application = await scopeSysId(client, scope);
      const res = await client.request<{ result?: unknown }>(
        'POST',
        tableUrl(client.origin, 'sys_update_set', { sysparm_fields: 'sys_id' }),
        {
          body: {
            json: {
              name,
              ...(args.description === undefined ? {} : { description: args.description }),
              application,
              state: 'in progress',
            },
          },
        },
      );
      id = createdId(res.body) ?? (await newestByName(client, name));
    }
    return { ...resultBase(ctx), created: true, via, updateSet: await readUpdateSet(client, id) };
  },
});

// ---------------------------------------------------------------------------
// update_set_set_current

function requireInProgress(set: UpdateSetInfo, argument: string): void {
  if (set.state !== 'in progress') {
    throw new ValidationError(argument, `the update set is "${set.state}", not "in progress"`);
  }
}

export const updateSetSetCurrent = defineTool({
  name: 'update_set_set_current',
  title: 'Make an update set current',
  description:
    "Make an in-progress update set current for the API identity, so its metadata changes are recorded there. This sets that user's preference, so it also changes the current update set in that user's own UI sessions.",
  group: 'updateset',
  tier: 'write',
  inputSchema: z.object({ instance: instanceInput, id: updateSetIdInput }),
  summary: (args) => ({
    action: 'Make an update set current for the API identity',
    target: `sys_update_set ${String(args['id'])}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const set = await readUpdateSet(client, args.id);
    requireInProgress(set, 'id');
    const before = await readCurrentUpdateSet(client);
    const { preferences } = await setCurrentUpdateSet(client, set);
    return {
      ...resultBase(ctx),
      updateSet: { ...refOf(set), isDefault: set.isDefault },
      application: set.application,
      previous: refOf(before.current),
      changed: preferences.length > 0,
      preferences,
    };
  },
});

// ---------------------------------------------------------------------------
// update_set_complete

export const updateSetComplete = defineTool({
  name: 'update_set_complete',
  title: 'Complete an update set',
  description:
    'Mark an update set complete so it can be retrieved by other instances. A Default set cannot be completed. If it was the current set, choose another with update_set_set_current before more metadata writes.',
  group: 'updateset',
  tier: 'write',
  inputSchema: z.object({ instance: instanceInput, id: updateSetIdInput }),
  summary: (args) => ({
    action: 'Mark an update set complete',
    target: `sys_update_set ${String(args['id'])}`,
    changes: ['state → complete'],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const set = await readUpdateSet(client, args.id);
    if (set.isDefault) {
      throw new ValidationError('id', 'a Default update set cannot be completed');
    }
    if (set.state === 'complete') {
      return {
        ...resultBase(ctx),
        updateSet: refOf(set),
        state: 'complete',
        alreadyComplete: true,
      };
    }
    const current = await readCurrentUpdateSet(client);
    await client.request(
      'PATCH',
      tableRecordUrl(client.origin, 'sys_update_set', set.sysId, {
        sysparm_fields: 'sys_id,state',
      }),
      { kind: 'record', body: { json: { state: 'complete' } } },
    );
    const after = await readUpdateSet(client, set.sysId);
    const wasCurrent = current.current?.sysId === set.sysId;
    return {
      ...resultBase(ctx),
      updateSet: refOf(after),
      state: after.state,
      previousState: set.state,
      ...(wasCurrent
        ? {
            wasCurrent: true,
            next: 'Choose another update set (update_set_create / update_set_set_current) before more metadata writes.',
          }
        : {}),
    };
  },
});

// ---------------------------------------------------------------------------
// CI/CD Update Set API

const sysIdArg = (describe: string): z.ZodString =>
  z.string().regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)').describe(describe);

export const updateSetRetrieve = defineTool({
  name: 'update_set_retrieve',
  title: 'Retrieve a remote update set',
  description:
    'Retrieve a completed update set from a remote instance (an update source) into this one, through the CI/CD API. Non-blocking: returns a progressId for cicd_progress_get. Needs the sn_cicd.sys_ci_automation or admin role.',
  group: 'updateset',
  tier: 'elevated',
  inputSchema: z.object({
    instance: instanceInput,
    updateSetId: sysIdArg('sys_id of the update set on the source instance.'),
    updateSourceId: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .optional()
      .describe('sys_id of the update source (sys_update_set_source).'),
    updateSourceInstanceId: z
      .string()
      .regex(/^[0-9a-f]{32}$/, 'must be an instance id (32 lowercase hex characters)')
      .optional()
      .describe('Instance id of the remote instance.'),
    autoPreview: z.boolean().optional().describe('Preview after retrieving. Default false.'),
    cleanupRetrieved: z
      .boolean()
      .optional()
      .describe('Remove an earlier retrieved copy of this update set first. Default false.'),
  }),
  summary: (args) => ({
    action: 'Retrieve a remote update set',
    target: `remote update set ${String(args['updateSetId'])}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { progress } = await cicdPost(
      client,
      ['update_set', 'retrieve'],
      {
        update_set_id: args.updateSetId,
        update_source_id: args.updateSourceId,
        update_source_instance_id: args.updateSourceInstanceId,
        auto_preview: args.autoPreview,
        cleanup_retrieved: args.cleanupRetrieved,
      },
      'plugin',
    );
    return started(ctx, progress);
  },
});

const remoteIdInput = sysIdArg(
  'sys_id of the retrieved update set (sys_remote_update_set), e.g. from update_set_list or the retrieve results.',
);

export const updateSetPreview = defineTool({
  name: 'update_set_preview',
  title: 'Preview a retrieved update set',
  description:
    'Preview a retrieved update set to find conflicts before commit, through the CI/CD API. Non-blocking: returns a progressId for cicd_progress_get. Retrieve it first if it is not on this instance.',
  group: 'updateset',
  tier: 'elevated',
  inputSchema: z.object({ instance: instanceInput, remoteUpdateSetId: remoteIdInput }),
  summary: (args) => ({
    action: 'Preview a retrieved update set',
    target: `sys_remote_update_set ${String(args['remoteUpdateSetId'])}`,
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { progress } = await cicdPost(
      client,
      ['update_set', 'preview', args.remoteUpdateSetId],
      {},
      'record',
    );
    return started(ctx, progress);
  },
});

export const updateSetCommit = defineTool({
  name: 'update_set_commit',
  title: 'Commit a retrieved update set',
  description:
    'Commit a retrieved, previewed update set, applying its changes to this instance, through the CI/CD API. forceCommit skips the preview requirement. Non-blocking: returns a progressId for cicd_progress_get.',
  group: 'updateset',
  tier: 'elevated',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    remoteUpdateSetId: remoteIdInput,
    forceCommit: z.boolean().optional().describe('Commit without a prior preview. Default false.'),
  }),
  summary: (args) => ({
    action: 'Commit a retrieved update set (applies its changes)',
    target: `sys_remote_update_set ${String(args['remoteUpdateSetId'])}`,
    ...(args['forceCommit'] === true ? { changes: ['force commit (no preview needed)'] } : {}),
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { progress } = await cicdPost(
      client,
      ['update_set', 'commit', args.remoteUpdateSetId],
      {},
      'record',
      args.forceCommit === undefined ? undefined : { force_commit: String(args.forceCommit) },
    );
    return started(ctx, progress);
  },
});

export const updateSetBackOut = defineTool({
  name: 'update_set_back_out',
  title: 'Back out an installed update set',
  description:
    'Back out a committed update set, undoing its changes on this instance, through the CI/CD API. rollbackInstalls (default true) also rolls back the batch install from the commit. Non-blocking: returns a progressId for cicd_progress_get.',
  group: 'updateset',
  tier: 'elevated',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    updateSetId: sysIdArg('sys_id of the installed update set (sys_update_set).'),
    rollbackInstalls: z
      .boolean()
      .optional()
      .describe('Also roll back the batch install from the commit. Default true.'),
  }),
  summary: (args) => ({
    action: 'Back out an installed update set (undoes its changes)',
    target: `sys_update_set ${String(args['updateSetId'])}`,
    ...(args['rollbackInstalls'] === false ? { changes: ['rollback installs: no'] } : {}),
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { progress } = await cicdPost(
      client,
      ['update_set', 'back_out'],
      { update_set_id: args.updateSetId, rollback_installs: args.rollbackInstalls ?? true },
      'record',
    );
    return started(ctx, progress);
  },
});
