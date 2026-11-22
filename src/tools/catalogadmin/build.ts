/**
 * The run shared by `catalog_item_build` and `catalog_variable_set_build` (SPEC §8.16): check
 * the update set, resolve and validate the whole definition (every problem at once), plan, then
 * either return the plan (`dryRun`) or confirm removals (SPEC §6.5) and write.
 */
import type { GateStop, SummaryParts, ToolContext, ToolData } from '../../server/define-tool.js';
import { confirmationRequired } from '../../permissions/confirm.js';
import type { SnRecord } from '../../sn/shape.js';
import { applyUpdateSetPlan, refOf, type UpdateSetPlan } from '../../sn/update-set-guard.js';
import { resultBase } from '../generic/common.js';
import { planFor } from '../dev/artifacts.js';
import { applyOps, opLabel } from './apply.js';
import {
  planForm,
  readForm,
  resolveSections,
  resolveVariables,
  varKey,
  type FormPlan,
  type Op,
  type PlanByKind,
  type RecordKind,
} from './form.js';
import { Problems, text } from './lookups.js';
import { isContainer, variableTypes, type VariableTypes } from './platform.js';
import type { RemoveDef, SectionDef, VariableDef } from './schema.js';

export const PARENT_KEY = 'parent';

/** What the item or set part of a build contributes. */
export interface ParentPart {
  /** The existing item or set (absent: it will be created). */
  readonly existingId?: string;
  /** Writes before the form (the record itself, then its categories and user criteria). */
  readonly before: Op[];
  /** Writes after the form (variable-set attachments). */
  readonly after: Op[];
  /** Deletes after the form's deletes (attachments detached). */
  readonly deletes: Op[];
  readonly byKind: PlanByKind;
}

export interface BuildArgs {
  readonly sections?: readonly SectionDef[] | undefined;
  readonly variables?: readonly VariableDef[] | undefined;
  readonly remove?: RemoveDef | undefined;
  readonly removeUnlisted?: boolean | undefined;
  readonly dryRun?: boolean | undefined;
  readonly updateSetId?: string | undefined;
}

export interface BuildSpec {
  /** `item` or `set`, for results. */
  readonly what: 'item' | 'set';
  readonly parentField: 'cat_item' | 'variable_set';
  readonly displayName: string;
  readonly sectionsAllowed: (problems: Problems) => boolean;
  /** Resolves the item or set; records problems. */
  resolveParent(ctx: ToolContext, problems: Problems, types: VariableTypes): Promise<ParentPart>;
}

const plain = (byKind: PlanByKind): Record<string, unknown> =>
  Object.fromEntries(Object.entries(byKind).filter(([, v]) => v !== undefined));

function counts(byKind: PlanByKind): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {};
  for (const [kind, p] of Object.entries(byKind)) {
    if (p === undefined) continue;
    out[kind] = {
      create: p.create.length,
      update: p.update.length,
      unchanged: p.unchanged.length,
      unmanaged: p.unmanaged.length,
      remove: p.remove.length,
    };
  }
  return out;
}

function namesBy(byKind: PlanByKind, key: 'unmanaged' | 'remove'): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [kind, p] of Object.entries(byKind)) {
    if (p !== undefined && p[key].length > 0) out[kind] = [...p[key]];
  }
  return out;
}

function changed(byKind: PlanByKind): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [kind, p] of Object.entries(byKind)) {
    if (p === undefined) continue;
    const names = [...p.create, ...p.update, ...p.remove];
    if (names.length > 0) out[kind] = names;
  }
  return out;
}

function merge(into: PlanByKind, from: PlanByKind): void {
  for (const [kind, p] of Object.entries(from) as Array<[RecordKind, PlanByKind[RecordKind]]>) {
    if (p !== undefined) into[kind] = p;
  }
}

/** The framework's confirmation summary (production): what the arguments ask for. */
export function argsSummary(action: string, target: string, args: BuildArgs): SummaryParts {
  const changes = [
    `${args.sections?.length ?? 0} section(s) and ${args.variables?.length ?? 0} variable(s) listed`,
  ];
  for (const [k, v] of Object.entries(args.remove ?? {})) {
    if (Array.isArray(v) && v.length > 0) changes.push(`remove ${k}: ${v.length}`);
  }
  if (args.removeUnlisted === true)
    changes.push('removeUnlisted: everything not listed is deleted');
  if (args.dryRun === true) changes.push('dry run: nothing is written');
  const removes = args.removeUnlisted === true || Object.keys(args.remove ?? {}).length > 0;
  return { action, target, changes, irreversible: removes && args.dryRun !== true };
}

export async function runBuild(
  ctx: ToolContext,
  args: BuildArgs,
  spec: BuildSpec,
): Promise<ToolData | GateStop> {
  const problems = new Problems();
  const usPlan: UpdateSetPlan = await planFor(ctx, args.updateSetId);
  const client = await ctx.instance.client();
  const types = await variableTypes(ctx);
  const parent = await spec.resolveParent(ctx, problems, types);

  const variables = args.variables ?? [];
  const extraFields = [...new Set(variables.flatMap((v) => Object.keys(v.fields ?? {})))].filter(
    (f) => /^[a-z_][a-z0-9_]{0,79}$/.test(f),
  );
  const existing =
    parent.existingId === undefined
      ? { records: [], choices: [] }
      : await readForm(client, spec.parentField, parent.existingId, extraFields);
  const byName = new Map<string, SnRecord>();
  for (const r of existing.records) {
    const name = text(r['name']);
    if (!byName.has(name) && !isContainer(types, text(r['type']))) byName.set(name, r);
  }
  for (const r of existing.records) {
    const name = text(r['name']);
    if (!byName.has(name)) byName.set(name, r);
  }
  const sections = await resolveSections(ctx, args.sections ?? [], problems);
  const resolved = await resolveVariables(ctx, variables, byName, types, problems);
  const form: FormPlan = planForm(
    {
      types,
      parentField: spec.parentField,
      parentKey: PARENT_KEY,
      existing,
      sections,
      variables: resolved,
      remove: args.remove,
      removeUnlisted: args.removeUnlisted === true,
      sectionsAllowed: spec.sectionsAllowed(problems),
    },
    problems,
  );
  problems.throwIfAny();

  const byKind: PlanByKind = {};
  merge(byKind, parent.byKind);
  merge(byKind, form.byKind);
  const ops = [
    ...parent.before,
    ...form.writes,
    ...parent.after,
    ...form.deletes,
    ...parent.deletes,
  ];
  const deletes = ops.filter((o) => o.action === 'delete');
  const updateSet = refOf(usPlan.expected);

  if (args.dryRun === true) {
    return {
      ...resultBase(ctx),
      dryRun: true,
      [spec.what]: spec.displayName,
      sysId: parent.existingId ?? null,
      plan: plain(byKind),
      counts: counts(byKind),
      reordered: form.reordered,
      writes: ops.length,
      updateSet,
      ...(usPlan.switchTo === null ? {} : { updateSetSwitch: refOf(usPlan.switchTo) }),
    };
  }

  if (deletes.length > 0) {
    // On production the framework already confirmed this exact call (SPEC §6.5); elsewhere a
    // build confirms only when it deletes or detaches something.
    const confirmedByFramework = confirmationRequired({
      tier: 'elevated',
      environment: ctx.instance.environment,
      alwaysConfirm: false,
    });
    if (!confirmedByFramework) {
      const stop = ctx.gate({
        tiers: ['elevated'],
        alwaysConfirm: true,
        summary: () => ({
          action: `Build ${spec.what === 'item' ? 'catalog item' : 'variable set'} "${spec.displayName}" and delete ${deletes.length} record(s)`,
          target: parent.existingId ?? spec.displayName,
          changes: deletes.map(opLabel),
          irreversible: true,
        }),
      });
      if (stop !== undefined) return stop;
    }
  }

  const switched = await applyUpdateSetPlan(client, usPlan);
  const seed = new Map<string, string>();
  if (parent.existingId !== undefined) seed.set(PARENT_KEY, parent.existingId);
  for (const [name, r] of byName) seed.set(varKey(name), text(r['sys_id']));
  const applied = await applyOps(client, ops, usPlan, seed);
  return {
    ...resultBase(ctx),
    [spec.what]: spec.displayName,
    sysId: applied.ids.get(PARENT_KEY) ?? null,
    created: parent.existingId === undefined,
    counts: counts(byKind),
    changed: changed(byKind),
    unmanaged: namesBy(byKind, 'unmanaged'),
    reordered: form.reordered,
    writes: applied.completed.length,
    updateSet,
    ...(applied.landingUnconfirmed.length === 0
      ? {}
      : { landingUnconfirmed: applied.landingUnconfirmed }),
    ...(switched === undefined ? {} : { updateSetSwitched: switched }),
  };
}
