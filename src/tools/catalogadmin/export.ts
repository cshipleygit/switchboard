/**
 * `catalog_item_export` (SPEC §8.16 "Export notes"): reads an item or a variable set back in the
 * shape the build tools take, in build order, with sections and columns rebuilt from the
 * containers. What the shape can't express is listed in `notExpressible`; masked defaults are
 * redacted; scripts are cut only to fit `limits.maxResultBytes`.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import type { SnClient } from '../../sn/client.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { servicesFor } from '../../sn/services.js';
import type { SnRecord } from '../../sn/shape.js';
import { freeTextQueryValue } from '../../validation/encoded-query.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { limitsOf, resultBase } from '../generic/common.js';
import { exportBehaviour, readBehaviour } from './behaviour.js';
import { setVariables } from './build.js';
import { formEntries, readForm } from './form.js';
import { text } from './lookups.js';
import { parseForm, type FormNode } from './placement.js';
import {
  ITEM_OWNED_FIELDS,
  SET_KIND,
  T,
  isContainer,
  takesChoices,
  takesLookup,
  variableTypes,
  type VariableTypes,
} from './platform.js';

const REDACTED = '[redacted]';

async function findTarget(
  client: SnClient,
  kind: 'item' | 'variable_set',
  id: string,
  catalog: string | undefined,
): Promise<SnRecord> {
  const table = kind === 'item' ? T.item : T.set;
  const fields =
    kind === 'item'
      ? ['sys_id', 'sys_class_name', ...ITEM_OWNED_FIELDS]
      : ['sys_id', 'internal_name', 'title', 'type', 'description'];
  const value = id.trim();
  let query: string;
  if (SYS_ID.test(value)) query = `sys_id=${value}`;
  else {
    const v = freeTextQueryValue(value, 'id');
    query = kind === 'item' ? `name=${v}` : `internal_name=${v}^ORtitle=${v}`;
    if (kind === 'item' && catalog !== undefined) {
      const c = catalog.trim();
      const catalogId = SYS_ID.test(c)
        ? c
        : text(
            (
              await listRecords(client, T.catalog, {
                query: `title=${freeTextQueryValue(c, 'catalog')}`,
                fields: ['sys_id'],
                limit: 2,
              })
            ).records[0]?.['sys_id'],
          );
      if (catalogId === '') throw new SnError('NOT_FOUND', `catalog: no catalog is titled "${c}"`);
      query += `^sc_catalogsLIKE${catalogId}`;
    }
  }
  const { records } = await listRecords(client, table, { query, fields, limit: 6 });
  if (records.length === 0) throw new SnError('NOT_FOUND', `id: no ${kind} matches "${value}"`);
  if (records.length > 1) {
    throw new SnError('REFERENCE_AMBIGUOUS', `id: ${records.length} records match "${value}"`, {
      hint:
        kind === 'item'
          ? 'Pass the sys_id, or catalog to narrow the name.'
          : 'Pass the sys_id of the one you mean.',
      data: { candidates: records.map((r) => ({ sysId: text(r['sys_id']) })) },
    });
  }
  return records[0] as SnRecord;
}

async function titles(
  client: SnClient,
  table: string,
  ids: readonly string[],
  field: string,
): Promise<Map<string, string>> {
  const clean = ids.filter((i) => SYS_ID.test(i));
  if (clean.length === 0) return new Map();
  const { records } = await listRecords(client, table, {
    query: `sys_idIN${clean.join(',')}`,
    fields: ['sys_id', field],
    limit: clean.length,
  });
  return new Map(records.map((r) => [text(r['sys_id']), text(r[field])]));
}

const bool = (v: unknown): boolean => text(v) === 'true';

function variableDef(
  r: SnRecord,
  types: VariableTypes,
  choices: readonly SnRecord[],
  dynamicLabels: ReadonlyMap<string, string>,
): Record<string, unknown> {
  const type = text(r['type']);
  const out: Record<string, unknown> = {
    name: text(r['name']),
    question: text(r['question_text']),
    type: types.labelOf.get(type),
  };
  if (bool(r['mandatory'])) out['mandatory'] = true;
  if (bool(r['read_only'])) out['readOnly'] = true;
  if (text(r['active']) === 'false') out['active'] = false;
  for (const [field, key] of [
    ['help_text', 'helpText'],
    ['tooltip', 'tooltip'],
    ['example_text', 'exampleText'],
  ] as const) {
    if (text(r[field]) !== '') out[key] = text(r[field]);
  }
  const dv = text(r['default_value']);
  if (dv !== '') out['defaultValue'] = type === types.code.masked ? REDACTED : dv;

  const table = text(r['reference']) || text(r['list_table']);
  if (table !== '' && (type === types.code.reference || type === types.code.listCollector)) {
    const ref: Record<string, unknown> = { table };
    const mode = text(r['use_reference_qualifier']);
    if (mode === 'advanced' && text(r['reference_qual']) !== '') {
      ref['qualifierScript'] = text(r['reference_qual']);
    } else if (mode === 'dynamic' && text(r['dynamic_ref_qual']) !== '') {
      ref['dynamicFilter'] =
        dynamicLabels.get(text(r['dynamic_ref_qual'])) ?? text(r['dynamic_ref_qual']);
    } else if (text(r['reference_qual_condition']) !== '') {
      ref['qualifier'] = text(r['reference_qual_condition']).replace(/\^EQ$/, '');
    }
    out['reference'] = ref;
  }
  if (takesLookup(types, type) && text(r['lookup_table']) !== '') {
    out['lookup'] = {
      table: text(r['lookup_table']),
      valueField: text(r['lookup_value']),
      labelFields: text(r['lookup_label'])
        .split(',')
        .map((s) => s.trim())
        .filter((s) => s !== ''),
    };
  }
  if (takesChoices(types, type)) {
    const own = choices
      .filter((c) => text(c['question']) === text(r['sys_id']))
      .sort((a, b) => Number(text(a['order'])) - Number(text(b['order'])));
    if (own.length > 0) {
      out['choices'] = own.map((c) => {
        const choice: Record<string, unknown> = { label: text(c['text']), value: text(c['value']) };
        const order = Number(text(c['order']));
        if (Number.isFinite(order) && text(c['order']) !== '') choice['order'] = order;
        const price = Number(text(c['misc']));
        if (Number.isFinite(price) && price !== 0) choice['price'] = price;
        return choice;
      });
    }
  }
  return out;
}

/** Cuts the longest script strings until the result fits (SPEC §8.16, like dev_artifact_get). */
function fit(
  result: Record<string, unknown>,
  variables: Array<Record<string, unknown>>,
  clientScripts: Array<Record<string, unknown>>,
  budget: number,
): string[] {
  const size = () => Buffer.byteLength(JSON.stringify(result), 'utf8');
  const truncated: string[] = [];
  const slots: Array<{ path: string; get: () => string; set: (v: string) => void }> = [];
  variables.forEach((v, i) => {
    if (typeof v['defaultValue'] === 'string') {
      slots.push({
        path: `variables[${i}].defaultValue`,
        get: () => v['defaultValue'] as string,
        set: (s) => (v['defaultValue'] = s),
      });
    }
    const ref = v['reference'] as Record<string, unknown> | undefined;
    if (ref !== undefined && typeof ref['qualifierScript'] === 'string') {
      slots.push({
        path: `variables[${i}].reference.qualifierScript`,
        get: () => ref['qualifierScript'] as string,
        set: (s) => (ref['qualifierScript'] = s),
      });
    }
  });
  clientScripts.forEach((s, i) => {
    if (typeof s['script'] === 'string') {
      slots.push({
        path: `clientScripts[${i}].script`,
        get: () => s['script'] as string,
        set: (v) => (s['script'] = v),
      });
    }
  });
  slots.sort((a, b) => b.get().length - a.get().length);
  for (const slot of slots) {
    const over = size() - budget;
    if (over <= 0) break;
    const value = slot.get();
    const keep = Math.max(0, value.length - over - 64);
    slot.set(`${value.slice(0, keep)}…[truncated ${value.length - keep} chars]`);
    truncated.push(slot.path);
  }
  return truncated;
}

export async function exportDefinition(
  ctx: ToolContext,
  kind: 'item' | 'variable_set',
  id: string,
  catalog: string | undefined,
): Promise<Record<string, unknown>> {
  const client = await ctx.instance.client();
  const types = await variableTypes(ctx);
  const target = await findTarget(client, kind, id, catalog);
  const sysId = text(target['sys_id']);
  const notExpressible: string[] = [];
  const definition: Record<string, unknown> = {};
  const setIds: string[] = [];

  if (kind === 'item') {
    const item: Record<string, unknown> = { id: sysId, name: text(target['name']) };
    const catalogIds = text(target['sc_catalogs'])
      .split(',')
      .filter((s) => s !== '');
    const catalogTitles = await titles(client, T.catalog, catalogIds, 'title');
    item['catalogs'] = catalogIds.map((c) => catalogTitles.get(c) ?? c);
    const cats = await listRecords(client, T.itemCategory, {
      query: `sc_cat_item=${sysId}`,
      fields: ['sc_category', 'sc_category.title'],
      limit: 50,
    });
    const primary = text(target['category']);
    const catList = cats.records
      .map((r) => ({ id: text(r['sc_category']), title: text(r['sc_category.title']) }))
      .sort((a, b) => (a.id === primary ? -1 : b.id === primary ? 1 : 0));
    if (catList.length > 0) item['categories'] = catList.map((c) => c.title || c.id);
    if (text(target['short_description']) !== '') {
      item['shortDescription'] = text(target['short_description']);
    }
    if (text(target['description']) !== '') item['description'] = text(target['description']);
    item['active'] = bool(target['active']);
    const flowId = text(target['flow_designer_flow']);
    if (flowId !== '')
      item['flow'] = (await titles(client, T.flow, [flowId], 'name')).get(flowId) ?? flowId;
    for (const [table, key] of [
      [T.availableFor, 'availableFor'],
      [T.notAvailableFor, 'notAvailableFor'],
    ] as const) {
      const rows = await listRecords(client, table, {
        query: `sc_cat_item=${sysId}`,
        fields: ['user_criteria', 'user_criteria.name'],
        limit: 50,
      });
      if (rows.records.length > 0) {
        item[key] = rows.records.map(
          (r) => text(r['user_criteria.name']) || text(r['user_criteria']),
        );
      }
    }
    if (text(target['sys_class_name']) !== T.item) {
      notExpressible.push(
        `the item class ${text(target['sys_class_name'])} (built as sc_cat_item)`,
      );
    }
    definition['item'] = item;
    const sets = await listRecords(client, T.setItem, {
      query: `sc_cat_item=${sysId}^ORDERBYorder`,
      fields: ['variable_set', 'variable_set.internal_name'],
      limit: 100,
    });
    setIds.push(...sets.records.map((r) => text(r['variable_set'])));
    if (sets.records.length > 0) {
      definition['variableSets'] = sets.records.map(
        (r) => text(r['variable_set.internal_name']) || text(r['variable_set']),
      );
    }
  } else {
    const setKind = Object.entries(SET_KIND).find(([, v]) => v === text(target['type']))?.[0];
    if (setKind === undefined) notExpressible.push(`the set type ${text(target['type'])}`);
    definition['set'] = {
      id: sysId,
      internalName: text(target['internal_name']),
      title: text(target['title']),
      kind: setKind ?? text(target['type']),
      ...(text(target['description']) === '' ? {} : { description: text(target['description']) }),
    };
  }

  // The form
  const form = await readForm(client, kind === 'item' ? 'cat_item' : 'variable_set', sysId, []);
  const parsed = parseForm(formEntries(types, form.records));
  for (const name of parsed.opaque) notExpressible.push(`nested or unbalanced container ${name}`);
  for (const name of parsed.unclosed) {
    notExpressible.push(`section ${name} has no container end (a build adds it)`);
  }
  const byName = new Map<string, SnRecord>();
  for (const r of form.records) {
    if (!isContainer(types, text(r['type']))) byName.set(text(r['name']), r);
  }
  const startByName = new Map<string, SnRecord>();
  for (const r of form.records) {
    if (text(r['type']) === types.code.containerStart) startByName.set(text(r['name']), r);
  }
  const layoutLabels = new Map(
    (await servicesFor(client).choices.choices(T.variable, 'layout')).map((c) => [
      c.value,
      c.label,
    ]),
  );
  const dynamicIds = form.records
    .map((r) => text(r['dynamic_ref_qual']))
    .filter((v) => SYS_ID.test(v));
  const dynamicLabels = await titles(client, T.dynamicFilter, dynamicIds, 'label');

  const sections: Array<Record<string, unknown>> = [];
  const variables: Array<Record<string, unknown>> = [];
  const hasSections = parsed.nodes.some((n) => n.kind === 'section');
  const emit = (name: string, section: string | null, column: 0 | 1): void => {
    const r = byName.get(name);
    if (r === undefined) return;
    if (types.labelOf.get(text(r['type'])) === undefined) {
      notExpressible.push(`variable ${name}: unknown type ${text(r['type'])}`);
      return;
    }
    const v = variableDef(r, types, form.choices, dynamicLabels);
    if (section !== null) v['section'] = section;
    else if (hasSections) v['section'] = null;
    if (column === 1) v['column'] = 2;
    variables.push(v);
  };
  for (const node of parsed.nodes as FormNode[]) {
    if (node.kind === 'var') {
      emit(node.name, null, 0);
      continue;
    }
    const start = startByName.get(node.name);
    const layout = text(start?.['layout']);
    sections.push({
      name: node.name,
      ...(text(start?.['question_text']) === '' ? {} : { title: text(start?.['question_text']) }),
      ...(bool(start?.['display_title']) ? { showTitle: true } : {}),
      layout: layoutLabels.get(layout) ?? layout,
    });
    for (const v of node.columns[0]) emit(v, node.name, 0);
    for (const v of node.columns[1]) emit(v, node.name, 1);
  }
  if (sections.length > 0) definition['sections'] = sections;
  definition['variables'] = variables;

  // UI policies and client scripts, with IO:<sys_id> turned back into names
  const parentField = kind === 'item' ? 'cat_item' : 'variable_set';
  const behaviour = await readBehaviour(client, parentField, sysId);
  let clientScripts: Array<Record<string, unknown>> = [];
  if (behaviour.policies.length > 0 || behaviour.scripts.length > 0) {
    const nameById = new Map<string, string>();
    const taken = new Map<string, number>();
    const add = (id: string, name: string): void => {
      nameById.set(id, name);
      taken.set(name, (taken.get(name) ?? 0) + 1);
    };
    for (const r of form.records) {
      const type = text(r['type']);
      if (!isContainer(types, type) || type === types.code.containerStart) {
        add(text(r['sys_id']), text(r['name']));
      }
    }
    for (const r of await setVariables(client, types, setIds)) {
      add(text(r['sys_id']), text(r['name']));
    }
    // A name two records share can't be told apart on the way back in.
    for (const [id, name] of [...nameById]) if ((taken.get(name) ?? 0) > 1) nameById.delete(id);
    const out = exportBehaviour(behaviour, nameById, notExpressible);
    if (out.uiPolicies.length > 0) definition['uiPolicies'] = out.uiPolicies;
    if (out.clientScripts.length > 0) definition['clientScripts'] = out.clientScripts;
    clientScripts = out.clientScripts;
  }

  const result: Record<string, unknown> = {
    ...resultBase(ctx),
    kind,
    sysId,
    definition,
    notExpressible,
  };
  const truncated = fit(result, variables, clientScripts, limitsOf(ctx).maxResultBytes - 1024);
  if (truncated.length > 0) result['truncated'] = truncated;
  return result;
}

export const catalogItemExport = defineTool({
  name: 'catalog_item_export',
  title: 'Export a catalog item',
  description:
    'Read a catalog item (or, with kind variable_set, a variable set) back in the shape catalog_item_build takes: item fields, sections with columns, variables in form order, choices, qualifiers, attached sets, UI policies, client scripts. notExpressible lists what the shape cannot hold. Masked defaults are redacted.',
  group: 'catalog_admin',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    kind: z.enum(['item', 'variable_set']).optional().describe('item (default) or variable_set.'),
    id: z
      .string()
      .min(1)
      .max(200)
      .describe('sys_id, or the exact name (item) / internal name or title (variable set).'),
    catalog: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Catalog title or sys_id, to tell items with the same name apart.'),
  }),
  handler: (args, ctx) => exportDefinition(ctx, args.kind ?? 'item', args.id, args.catalog),
});
