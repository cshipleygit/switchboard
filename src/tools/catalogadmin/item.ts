/**
 * `catalog_item_build` (SPEC §8.16): the item record (catalogs, categories, flow, user criteria,
 * other fields), its form, and its variable-set attachments.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { freeTextQueryValue } from '../../validation/encoded-query.js';
import type { FieldMap } from '../../validation/fields.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { assertNoPasswordFields, writableFieldMap } from '../generic/write-common.js';
import { PARENT_KEY, argsSummary, runBuild, type ParentPart } from './build.js';
import { assignOrders } from './placement.js';
import { diffFields, emptyKind, type Op, type PlanByKind } from './form.js';
import { findOne, readById, text, type Found, type Problems } from './lookups.js';
import { CATALOG_ADMIN_ROLES, updateSetIdInput } from './common.js';
import { ITEM_OWNED_FIELDS, T } from './platform.js';
import {
  clientScriptsInput,
  dryRunInput,
  itemShape,
  removeInput,
  removeUnlistedInput,
  sectionsInput,
  uiPoliciesInput,
  variablesInput,
  type ItemDef,
  type RemoveDef,
} from './schema.js';

const ITEM_FIELDS = ['sys_id', 'sys_class_name', ...ITEM_OWNED_FIELDS];

async function resolveAll(
  ctx: ToolContext,
  list: readonly string[] | undefined,
  path: string,
  problems: Problems,
  spec: Parameters<typeof findOne>[1],
): Promise<Found[]> {
  const client = await ctx.instance.client();
  const out: Found[] = [];
  for (const [i, input] of (list ?? []).entries()) {
    const found = await findOne(client, spec, input, `${path}[${i}]`, problems);
    if (found === undefined) continue;
    if (out.some((f) => f.sysId === found.sysId)) {
      problems.add(`${path}[${i}]`, `${input} is listed twice`);
    } else out.push(found);
  }
  return out;
}

/** The item by `id`, else by name within the first catalog (SPEC §8.16 Matching). */
async function matchItem(
  ctx: ToolContext,
  item: ItemDef,
  firstCatalog: string | undefined,
  extraFields: readonly string[],
  problems: Problems,
): Promise<SnRecord | undefined> {
  const client = await ctx.instance.client();
  const fields = [...new Set([...ITEM_FIELDS, ...extraFields])];
  if (item.id !== undefined) {
    const rec = await readById(client, T.item, item.id, fields);
    if (rec === undefined) problems.add('item.id', `no catalog item has sys_id ${item.id}`);
    else if (text(rec['sys_class_name']) !== T.item) {
      problems.add('item.id', `the record is a ${text(rec['sys_class_name'])}, not a catalog item`);
      return undefined;
    }
    return rec;
  }
  if (firstCatalog === undefined) return undefined;
  const name = await problems.catch('item.name', () => freeTextQueryValue(item.name, 'item.name'));
  if (name === undefined) return undefined;
  const { records } = await listRecords(client, T.item, {
    query: `name=${name}^sc_catalogsLIKE${firstCatalog}^sys_class_name=${T.item}`,
    fields,
    limit: 6,
  });
  if (records.length > 1) {
    throw new SnError(
      'REFERENCE_AMBIGUOUS',
      `item: ${records.length} catalog items are named "${item.name}" in the first catalog`,
      {
        hint: 'Pass item.id (the sys_id of the one you mean).',
        data: { candidates: records.map((r) => ({ sysId: text(r['sys_id']) })) },
      },
    );
  }
  return records[0];
}

async function itemPart(
  ctx: ToolContext,
  item: ItemDef,
  variableSets: readonly string[] | undefined,
  remove: RemoveDef | undefined,
  removeUnlisted: boolean,
  problems: Problems,
): Promise<ParentPart> {
  const client = await ctx.instance.client();
  const byKind: PlanByKind = {};
  const before: Op[] = [];
  const after: Op[] = [];
  const deletes: Op[] = [];
  const setIds: string[] = [];

  const catalogs = await resolveAll(ctx, item.catalogs, 'item.catalogs', problems, {
    table: T.catalog,
    matchFields: ['title'],
    what: 'catalog',
  });
  const catalogIds = catalogs.map((c) => c.sysId);
  const categories =
    catalogIds.length === 0
      ? []
      : await resolveAll(ctx, item.categories, 'item.categories', problems, {
          table: T.category,
          matchFields: ['title'],
          extra: `sc_catalogIN${catalogIds.join(',')}`,
          what: 'category in these catalogs',
        });
  const flow =
    item.flow === undefined
      ? undefined
      : await findOne(
          client,
          { table: T.flow, matchFields: ['name', 'internal_name'], what: 'flow' },
          item.flow,
          'item.flow',
          problems,
        );
  const criteriaSpec = { table: T.userCriteria, matchFields: ['name'], what: 'user criteria' };
  const available = await resolveAll(
    ctx,
    item.availableFor,
    'item.availableFor',
    problems,
    criteriaSpec,
  );
  const notAvailable = await resolveAll(
    ctx,
    item.notAvailableFor,
    'item.notAvailableFor',
    problems,
    criteriaSpec,
  );
  const sets = await resolveAll(ctx, variableSets, 'variableSets', problems, {
    table: T.set,
    matchFields: ['internal_name', 'title'],
    what: 'variable set',
  });

  const extra: FieldMap = {};
  if (item.fields !== undefined) {
    const f = await problems.catch('item.fields', async () => {
      const m = writableFieldMap(item.fields as Record<string, unknown>);
      await assertNoPasswordFields(ctx, T.item, m);
      return m;
    });
    for (const [k, v] of Object.entries(f ?? {})) {
      if (ITEM_OWNED_FIELDS.has(k)) problems.add(`item.fields.${k}`, 'is set by its own input');
      else extra[k] = v;
    }
  }
  const existing = await matchItem(ctx, item, catalogIds[0], Object.keys(extra), problems);
  const existingId = existing === undefined ? undefined : text(existing['sys_id']);

  // The item record
  const desired: FieldMap = { name: item.name, ...extra };
  if (catalogs.length === item.catalogs.length) desired['sc_catalogs'] = catalogIds.join(',');
  if (categories[0] !== undefined) desired['category'] = categories[0].sysId;
  if (item.shortDescription !== undefined) desired['short_description'] = item.shortDescription;
  if (item.description !== undefined) desired['description'] = item.description;
  if (item.active !== undefined) desired['active'] = item.active;
  else if (existing === undefined) desired['active'] = true;
  if (flow !== undefined) desired['flow_designer_flow'] = flow.sysId;
  const itemPlan = emptyKind();
  byKind.item = itemPlan;
  if (existing === undefined) {
    itemPlan.create.push(item.name);
    before.push({
      kind: 'item',
      action: 'create',
      table: T.item,
      name: item.name,
      fields: desired,
      produces: PARENT_KEY,
    });
  } else {
    const changes = diffFields(desired, existing);
    if (Object.keys(changes).length === 0) itemPlan.unchanged.push(item.name);
    else {
      itemPlan.update.push(item.name);
      before.push({
        kind: 'item',
        action: 'update',
        table: T.item,
        name: item.name,
        sysId: existingId as string,
        fields: changes,
      });
    }
  }

  // Categories and user criteria: added when missing, never removed (SPEC §8.16 lists no removal).
  const rows = async (table: string, field: string): Promise<SnRecord[]> =>
    existingId === undefined
      ? []
      : (
          await listRecords(client, table, {
            query: `sc_cat_item=${existingId}`,
            fields: ['sys_id', field, `${field}.${field === 'sc_category' ? 'title' : 'name'}`],
            limit: 500,
          })
        ).records;
  const links: Array<{
    kind: 'category' | 'availableFor' | 'notAvailableFor';
    table: string;
    field: string;
    wanted: Found[];
    given: boolean;
  }> = [
    {
      kind: 'category',
      table: T.itemCategory,
      field: 'sc_category',
      wanted: categories,
      given: item.categories !== undefined,
    },
    {
      kind: 'availableFor',
      table: T.availableFor,
      field: 'user_criteria',
      wanted: available,
      given: item.availableFor !== undefined,
    },
    {
      kind: 'notAvailableFor',
      table: T.notAvailableFor,
      field: 'user_criteria',
      wanted: notAvailable,
      given: item.notAvailableFor !== undefined,
    },
  ];
  for (const l of links) {
    const have = await rows(l.table, l.field);
    if (!l.given && have.length === 0) continue;
    const plan = emptyKind();
    byKind[l.kind] = plan;
    const haveIds = new Set(have.map((r) => text(r[l.field])));
    for (const w of l.wanted) {
      const name = w.display || w.sysId;
      if (haveIds.has(w.sysId)) {
        plan.unchanged.push(name);
        continue;
      }
      plan.create.push(name);
      before.push({
        kind: l.kind,
        action: 'create',
        table: l.table,
        name,
        fields: { [l.field]: w.sysId },
        links: { sc_cat_item: PARENT_KEY },
        unlessExists: ['sc_cat_item', l.field],
      });
    }
    const wantedIds = new Set(l.wanted.map((w) => w.sysId));
    for (const r of have) {
      if (wantedIds.has(text(r[l.field]))) continue;
      plan.unmanaged.push(
        text(r[`${l.field}.${l.field === 'sc_category' ? 'title' : 'name'}`]) || text(r[l.field]),
      );
    }
  }

  // Variable-set attachments (io_set_item), in the given order.
  const attached =
    existingId === undefined
      ? []
      : (
          await listRecords(client, T.setItem, {
            query: `sc_cat_item=${existingId}^ORDERBYorder`,
            fields: ['sys_id', 'variable_set', 'variable_set.internal_name', 'order'],
            limit: 100,
          })
        ).records;
  if (variableSets !== undefined || attached.length > 0 || remove?.variableSets !== undefined) {
    const plan = emptyKind();
    byKind.variableSet = plan;
    const nameOf = (r: SnRecord): string =>
      text(r['variable_set.internal_name']) || text(r['variable_set']);
    const detach = new Set<string>();
    for (const [i, input] of (remove?.variableSets ?? []).entries()) {
      const v = input.trim();
      const hit = attached.find((r) =>
        SYS_ID.test(v) ? text(r['variable_set']) === v : nameOf(r) === v,
      );
      if (hit === undefined) problems.add(`remove.variableSets[${i}]`, `${v} is not attached`);
      else if (sets.some((s) => s.sysId === text(hit['variable_set']))) {
        problems.add(`remove.variableSets[${i}]`, `${v} is also listed in variableSets`);
      } else detach.add(text(hit['sys_id']));
    }
    if (removeUnlisted) {
      for (const r of attached) {
        if (!sets.some((s) => s.sysId === text(r['variable_set']))) detach.add(text(r['sys_id']));
      }
    }
    const kept = attached.filter((r) => !detach.has(text(r['sys_id'])));
    // The listed sets in order, unlisted ones stay where they are relative to each other.
    const listedIds = sets.map((s) => s.sysId);
    const unlisted = kept.filter((r) => !listedIds.includes(text(r['variable_set'])));
    const sequence = [
      ...unlisted.map((r) => ({
        rec: r as SnRecord | undefined,
        setId: text(r['variable_set']),
        name: nameOf(r),
      })),
      ...sets.map((s) => ({
        rec: kept.find((r) => text(r['variable_set']) === s.sysId),
        setId: s.sysId,
        name: s.display || s.sysId,
      })),
    ];
    const orders = assignOrders(
      sequence.map((e) => (e.rec === undefined ? undefined : Number(text(e.rec['order'])) || 0)),
    );
    setIds.push(...sequence.map((e) => e.setId));
    sequence.forEach((e, i) => {
      const order = orders[i] as number;
      const listed = listedIds.includes(e.setId);
      if (e.rec === undefined) {
        plan.create.push(e.name);
        after.push({
          kind: 'variableSet',
          action: 'create',
          table: T.setItem,
          name: e.name,
          fields: { variable_set: e.setId, order },
          links: { sc_cat_item: PARENT_KEY },
        });
        return;
      }
      const changes = diffFields({ order }, e.rec);
      if (listed) {
        if (Object.keys(changes).length === 0) plan.unchanged.push(e.name);
        else plan.update.push(e.name);
      } else plan.unmanaged.push(e.name);
      if (Object.keys(changes).length > 0) {
        after.push({
          kind: 'variableSet',
          action: 'update',
          table: T.setItem,
          name: e.name,
          sysId: text(e.rec['sys_id']),
          fields: changes,
          ...(listed ? {} : { reorderOnly: true }),
        });
      }
    });
    for (const r of attached) {
      if (!detach.has(text(r['sys_id']))) continue;
      plan.remove.push(nameOf(r));
      deletes.push({
        kind: 'variableSet',
        action: 'delete',
        table: T.setItem,
        name: nameOf(r),
        sysId: text(r['sys_id']),
      });
    }
  }

  return {
    ...(existingId === undefined ? {} : { existingId }),
    before,
    after,
    deletes,
    byKind,
    setIds,
  };
}

export const catalogItemBuild = defineTool({
  name: 'catalog_item_build',
  title: 'Build a catalog item',
  description:
    'Create or update a catalog item and its form from one definition: item fields, sections, variables (in form order), choices, variable sets, client scripts. UI policies and onChange scripts must be made in the UI first; builds then update them. Re-runs are safe: unchanged records skipped, unlisted kept. All problems reported at once. dryRun returns the plan. Removing needs remove/removeUnlisted.',
  group: 'catalog_admin',
  tier: 'elevated',
  requiredRoles: CATALOG_ADMIN_ROLES,
  inputSchema: z.object({
    instance: instanceInput,
    item: itemShape.describe('The item: name, catalogs, categories, flow, user criteria, fields.'),
    sections: sectionsInput,
    variables: variablesInput,
    variableSets: z
      .array(z.string().min(1).max(200))
      .max(20)
      .optional()
      .describe('Variable sets to attach, in order (internal names, titles or sys_ids).'),
    uiPolicies: uiPoliciesInput,
    clientScripts: clientScriptsInput,
    dryRun: dryRunInput,
    remove: removeInput,
    removeUnlisted: removeUnlistedInput,
    updateSetId: updateSetIdInput,
  }),
  summary: (args) =>
    argsSummary(`Build catalog item "${args.item.name}"`, args.item.id ?? args.item.name, args),
  handler: (args, ctx) =>
    runBuild(ctx, args, {
      what: 'item',
      parentField: 'cat_item',
      displayName: args.item.name,
      sectionsAllowed: () => true,
      resolveParent: (c, problems) =>
        itemPart(
          c,
          args.item,
          args.variableSets,
          args.remove,
          args.removeUnlisted === true,
          problems,
        ),
    }),
});
