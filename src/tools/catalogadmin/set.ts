/**
 * `catalog_variable_set_build` (SPEC §8.16): a single-row or multi-row variable set and its
 * form, so a set can be built once and attached to many items.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import type { FieldMap } from '../../validation/fields.js';
import { assertNoPasswordFields, writableFieldMap } from '../generic/write-common.js';
import { PARENT_KEY, argsSummary, runBuild, type ParentPart } from './build.js';
import { CATALOG_ADMIN_ROLES, updateSetIdInput } from './common.js';
import { diffFields, emptyKind, type Op } from './form.js';
import { readById, text, type Problems } from './lookups.js';
import { SET_KIND, SET_OWNED_FIELDS, T } from './platform.js';
import {
  clientScriptsInput,
  dryRunInput,
  removeInput,
  removeUnlistedInput,
  sectionsInput,
  setShape,
  uiPoliciesInput,
  variablesInput,
  type SetDef,
} from './schema.js';

const SET_FIELDS = ['sys_id', ...SET_OWNED_FIELDS];

async function setPart(
  ctx: ToolContext,
  set: SetDef,
  problems: Problems,
): Promise<ParentPart & { readonly kindValue: string }> {
  const client = await ctx.instance.client();
  const extra: FieldMap = {};
  if (set.fields !== undefined) {
    const f = await problems.catch('set.fields', async () => {
      const m = writableFieldMap(set.fields as Record<string, unknown>);
      await assertNoPasswordFields(ctx, T.set, m);
      return m;
    });
    for (const [k, v] of Object.entries(f ?? {})) {
      if (SET_OWNED_FIELDS.has(k)) problems.add(`set.fields.${k}`, 'is set by its own input');
      else extra[k] = v;
    }
  }
  const fields = [...new Set([...SET_FIELDS, ...Object.keys(extra)])];
  let existing: SnRecord | undefined;
  if (set.id !== undefined) {
    existing = await readById(client, T.set, set.id, fields);
    if (existing === undefined) problems.add('set.id', `no variable set has sys_id ${set.id}`);
  } else {
    const { records } = await listRecords(client, T.set, {
      query: `internal_name=${set.internalName}`,
      fields,
      limit: 6,
    });
    if (records.length > 1) {
      throw new SnError(
        'REFERENCE_AMBIGUOUS',
        `set: ${records.length} variable sets have the internal name ${set.internalName}`,
        {
          hint: 'Pass set.id (the sys_id of the one you mean).',
          data: { candidates: records.map((r) => ({ sysId: text(r['sys_id']) })) },
        },
      );
    }
    existing = records[0];
  }
  const kindValue = SET_KIND[set.kind];
  const desired: FieldMap = {
    internal_name: set.internalName,
    title: set.title,
    type: kindValue,
    ...extra,
  };
  if (set.description !== undefined) desired['description'] = set.description;
  const plan = emptyKind();
  const before: Op[] = [];
  if (existing === undefined) {
    plan.create.push(set.internalName);
    before.push({
      kind: 'set',
      action: 'create',
      table: T.set,
      name: set.internalName,
      fields: desired,
      produces: PARENT_KEY,
    });
  } else {
    const changes = diffFields(desired, existing);
    if (Object.keys(changes).length === 0) plan.unchanged.push(set.internalName);
    else {
      plan.update.push(set.internalName);
      before.push({
        kind: 'set',
        action: 'update',
        table: T.set,
        name: set.internalName,
        sysId: text(existing['sys_id']),
        fields: changes,
      });
    }
  }
  return {
    ...(existing === undefined ? {} : { existingId: text(existing['sys_id']) }),
    before,
    after: [],
    deletes: [],
    byKind: { set: plan },
    kindValue,
  };
}

export const catalogVariableSetBuild = defineTool({
  name: 'catalog_variable_set_build',
  title: 'Build a variable set',
  description:
    'Create or update a variable set (single_row or multi_row) with its variables and client scripts, the same way catalog_item_build does for items (UI policies and onChange scripts are made in the UI first, then updated). Multi-row sets take no sections. Re-runs are safe; unlisted records are kept unless removeUnlisted. dryRun returns the plan.',
  group: 'catalog_admin',
  tier: 'elevated',
  requiredRoles: CATALOG_ADMIN_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    set: setShape.describe('The set: internalName (match key), title, kind, description.'),
    sections: sectionsInput,
    variables: variablesInput,
    uiPolicies: uiPoliciesInput,
    clientScripts: clientScriptsInput,
    dryRun: dryRunInput,
    remove: removeInput,
    removeUnlisted: removeUnlistedInput,
    updateSetId: updateSetIdInput,
  }),
  summary: (args) =>
    argsSummary(
      `Build variable set "${args.set.internalName}"`,
      args.set.id ?? args.set.internalName,
      args,
    ),
  handler: (args, ctx) => {
    if (args.remove?.variableSets !== undefined) {
      throw new SnError('VALIDATION_ERROR', 'remove.variableSets: applies to items only', {
        data: { argument: 'remove.variableSets' },
      });
    }
    return runBuild(ctx, args, {
      what: 'set',
      parentField: 'variable_set',
      displayName: args.set.internalName,
      sectionsAllowed: () => args.set.kind === 'single_row',
      resolveParent: (c, problems) => setPart(c, args.set, problems),
    });
  },
});
