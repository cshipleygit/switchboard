/**
 * Catalog UI policies (with their actions) and catalog client scripts (SPEC §8.16), shared by
 * both build tools and the export. Variables are named in the definition and stored by the
 * platform as `IO:<sys_id>`; a variable created earlier in the same run is filled in at write
 * time (`Op.compose`). Matching: policies by name (`short_description`), their actions by
 * variable, client scripts by name. Unlisted records are kept (`unmanaged`) unless removed.
 */
import type { SnClient } from '../../sn/client.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import { freeTextQueryValue } from '../../validation/encoded-query.js';
import type { FieldMap } from '../../validation/fields.js';
import { SYS_ID } from '../../validation/identifiers.js';
import {
  composeValue,
  diffFields,
  emptyKind,
  varKey,
  type ComposePart,
  type KindPlan,
  type Op,
  type PlanByKind,
} from './form.js';
import { text, type Problems } from './lookups.js';
import {
  ACTION_LEAVE_ALONE,
  POLICY_CONDITION_END,
  T,
  UI_TYPE_VALUE,
  variableRef,
} from './platform.js';
import type {
  ClientScriptDef,
  PolicyConditionDef,
  PolicyOperator,
  RemoveDef,
  UiPolicyDef,
  UiType,
} from './schema.js';

/** A variable (or a section's container start) a policy or script can name. */
export interface VariableRef {
  /** Its sys_id, when it exists before the run. */
  readonly sysId?: string;
  /** Set for a section container (allowed in actions only). */
  readonly section?: boolean;
}

/**
 * The names a policy or script can use, after this run's removals: the form's variables and
 * sections and, for items, the variables of the sets attached after the run. `null` marks a
 * name held by more than one variable (an error only when used).
 */
export type KnownVariables = ReadonlyMap<string, VariableRef | null>;

export interface BehaviourInput {
  readonly parentField: 'cat_item' | 'variable_set';
  readonly parentKey: string;
  readonly known: KnownVariables;
  /** sys_id → name of the variables this run deletes. */
  readonly removedVariables: ReadonlyMap<string, string>;
  readonly uiPolicies: readonly UiPolicyDef[] | undefined;
  readonly clientScripts: readonly ClientScriptDef[] | undefined;
  readonly remove: RemoveDef | undefined;
  readonly removeUnlisted: boolean;
}

export interface BehaviourPlan {
  readonly writes: Op[];
  readonly deletes: Op[];
  readonly byKind: PlanByKind;
}

/** Link fields per parent kind. */
function linkFields(parentField: 'cat_item' | 'variable_set') {
  const item = parentField === 'cat_item';
  return {
    appliesTo: item ? 'item' : 'set',
    policy: item ? 'catalog_item' : 'variable_set',
    script: item ? 'cat_item' : 'variable_set',
  } as const;
}

const POLICY_FIELDS = [
  'sys_id',
  'short_description',
  'catalog_conditions',
  'on_load',
  'reverse_if_false',
  'applies_to',
  'run_scripts',
  'active',
  'order',
];
const ACTION_FIELDS = [
  'sys_id',
  'ui_policy',
  'catalog_variable',
  'variable',
  'visible',
  'mandatory',
  'disabled',
  'order',
];
const SCRIPT_FIELDS = ['sys_id', 'name', 'type', 'cat_variable', 'script', 'ui_type', 'applies_to'];

export interface ExistingBehaviour {
  readonly policies: readonly SnRecord[];
  readonly actions: readonly SnRecord[];
  readonly scripts: readonly SnRecord[];
}

export async function readBehaviour(
  client: SnClient,
  parentField: 'cat_item' | 'variable_set',
  parentId: string,
): Promise<ExistingBehaviour> {
  const links = linkFields(parentField);
  const policies = (
    await listRecords(client, T.uiPolicy, {
      query: `${links.policy}=${parentId}^ORDERBYorder`,
      fields: POLICY_FIELDS,
      limit: 500,
    })
  ).records;
  const actions: SnRecord[] = [];
  const ids = policies.map((p) => text(p['sys_id'])).filter((v) => SYS_ID.test(v));
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    actions.push(
      ...(
        await listRecords(client, T.uiPolicyAction, {
          query: `ui_policyIN${chunk.join(',')}^ORDERBYorder`,
          fields: ACTION_FIELDS,
          limit: 5000,
        })
      ).records,
    );
  }
  const scripts = (
    await listRecords(client, T.clientScript, {
      query: `${links.script}=${parentId}^ORDERBYname`,
      fields: SCRIPT_FIELDS,
      limit: 500,
    })
  ).records;
  return { policies, actions, scripts };
}

// ---------------------------------------------------------------------------
// Planning

/** `IO:<sys_id>` as compose parts (the id key when the variable is created in this run). */
function refParts(name: string, ref: VariableRef): ComposePart[] {
  return ref.sysId === undefined ? ['IO:', { id: varKey(name) }] : [variableRef(ref.sysId)];
}

/** Literal fields when every part is known now, else a compose entry. */
function place(
  fields: FieldMap,
  compose: Record<string, ComposePart[]>,
  field: string,
  parts: ComposePart[],
): void {
  const v = composeValue(parts, new Map());
  if (v === undefined) compose[field] = parts;
  else fields[field] = v;
}

const IO_ID = /IO:([0-9a-f]{32})/g;
const idsIn = (v: string): string[] => [...v.matchAll(IO_ID)].map((m) => m[1] as string);

function lookupVariable(
  known: KnownVariables,
  name: string,
  path: string,
  problems: Problems,
  allowSection: boolean,
): VariableRef | undefined {
  const ref = known.get(name);
  if (ref === undefined) {
    problems.add(path, `${name} is not a variable of this form`);
    return undefined;
  }
  if (ref === null) {
    problems.add(path, `more than one variable is named ${name} (on the form or its sets)`);
    return undefined;
  }
  if (ref.section === true && !allowSection) {
    problems.add(path, `${name} is a section; conditions need a variable`);
    return undefined;
  }
  return ref;
}

/** What the platform won't take through the Table API (M29 PDI check; PLAN.md Platform facts). */
const NEW_POLICY =
  "a new UI policy can't be built through the Table API (the platform drops its actions' link to the policy). Create it in the UI; later builds can update it";
const NEW_ACTION =
  "a new UI policy action can't be added through the Table API (the platform drops its link to the policy). Add it in the UI";
const ACTION_VARIABLE =
  "the variable of a UI policy action can't be changed through the Table API. Change it in the UI";
const ON_CHANGE_VARIABLE =
  "the variable an onChange script watches can't be set through the Table API (the platform drops it). Create the script in the UI; later builds can update its script";

const same = (a: unknown, b: unknown): boolean =>
  (typeof a === 'string' ? a : '') === (typeof b === 'string' ? b : '');

const UNARY: ReadonlySet<PolicyOperator> = new Set(['ISEMPTY', 'ISNOTEMPTY']);

async function conditionParts(
  def: UiPolicyDef,
  path: string,
  known: KnownVariables,
  problems: Problems,
): Promise<ComposePart[] | undefined> {
  const parts: ComposePart[] = [];
  let ok = true;
  const joiner = def.match === 'any' ? '^OR' : '^';
  for (const [i, c] of def.when.entries()) {
    const at = `${path}.when[${i}]`;
    const ref = lookupVariable(known, c.variable, `${at}.variable`, problems, false);
    const value = await conditionValue(c, at, problems);
    if (ref === undefined || value === undefined) {
      ok = false;
      continue;
    }
    if (i > 0) parts.push(joiner);
    parts.push(...refParts(c.variable, ref), `${c.operator}${value}`);
  }
  if (!ok) return undefined;
  parts.push(POLICY_CONDITION_END);
  return parts;
}

async function conditionValue(
  c: PolicyConditionDef,
  at: string,
  problems: Problems,
): Promise<string | undefined> {
  if (UNARY.has(c.operator)) {
    if (c.value !== undefined && c.value !== '') {
      problems.add(`${at}.value`, `${c.operator} takes no value`);
      return undefined;
    }
    return '';
  }
  if (c.value === undefined) {
    problems.add(`${at}.value`, `${c.operator} needs a value`);
    return undefined;
  }
  // The value becomes part of a stored encoded query: no ^, line breaks or javascript:.
  return problems.catch(`${at}.value`, () => freeTextQueryValue(c.value, `${at}.value`));
}

const actionValue = (v: boolean | undefined): string =>
  v === undefined ? ACTION_LEAVE_ALONE : v ? 'true' : 'false';

/** The name an existing action is matched by: its `variable`, else the variable it points to. */
function actionName(r: SnRecord, nameById: ReadonlyMap<string, string>): string {
  const n = text(r['variable']);
  if (n !== '') return n;
  const id = idsIn(text(r['catalog_variable']))[0];
  return id === undefined ? text(r['sys_id']) : (nameById.get(id) ?? text(r['sys_id']));
}

export async function planBehaviour(
  input: BehaviourInput,
  existing: ExistingBehaviour,
  problems: Problems,
): Promise<BehaviourPlan> {
  const links = linkFields(input.parentField);
  const parentLink = (field: string) => ({ [field]: input.parentKey });
  const writes: Op[] = [];
  const deletes: Op[] = [];
  const byKind: PlanByKind = {};
  const nameById = new Map<string, string>();
  for (const [name, ref] of input.known)
    if (ref?.sysId !== undefined) nameById.set(ref.sysId, name);
  for (const [id, name] of input.removedVariables) nameById.set(id, name);

  const listedPolicies = input.uiPolicies ?? [];
  const listedScripts = input.clientScripts ?? [];
  const policyPlan: KindPlan = emptyKind();
  const actionPlan: KindPlan = emptyKind();
  const scriptPlan: KindPlan = emptyKind();
  if (listedPolicies.length > 0 || existing.policies.length > 0) {
    byKind.uiPolicy = policyPlan;
    byKind.uiPolicyAction = actionPlan;
  }
  if (listedScripts.length > 0 || existing.scripts.length > 0) byKind.clientScript = scriptPlan;

  const actionsOf = (policyId: string) =>
    existing.actions.filter((a) => text(a['ui_policy']) === policyId);
  const policiesNamed = (name: string) =>
    existing.policies.filter((p) => text(p['short_description']) === name);

  // Removals asked for by name
  const removePolicies = new Set<string>();
  const listedPolicyNames = new Set(listedPolicies.map((p) => p.name));
  (input.remove?.uiPolicies ?? []).forEach((name, i) => {
    if (policiesNamed(name).length === 0) {
      problems.add(`remove.uiPolicies[${i}]`, `no UI policy named ${name}`);
    } else if (listedPolicyNames.has(name)) {
      problems.add(`remove.uiPolicies[${i}]`, `${name} is also listed in uiPolicies`);
    } else removePolicies.add(name);
  });
  const removeScripts = new Set<string>();
  const listedScriptNames = new Set(listedScripts.map((s) => s.name));
  (input.remove?.clientScripts ?? []).forEach((name, i) => {
    if (!existing.scripts.some((s) => text(s['name']) === name)) {
      problems.add(`remove.clientScripts[${i}]`, `no client script named ${name}`);
    } else if (listedScriptNames.has(name)) {
      problems.add(`remove.clientScripts[${i}]`, `${name} is also listed in clientScripts`);
    } else removeScripts.add(name);
  });
  if (input.removeUnlisted) {
    for (const p of existing.policies) {
      const n = text(p['short_description']);
      if (!listedPolicyNames.has(n)) removePolicies.add(n);
    }
    for (const s of existing.scripts) {
      const n = text(s['name']);
      if (!listedScriptNames.has(n)) removeScripts.add(n);
    }
  }

  // UI policies
  const seenPolicies = new Set<string>();
  for (const [index, def] of listedPolicies.entries()) {
    const path = `uiPolicies[${index}]`;
    if (seenPolicies.has(def.name)) {
      problems.add(`${path}.name`, `UI policy ${def.name} is listed twice`);
    }
    seenPolicies.add(def.name);
    const matches = policiesNamed(def.name);
    if (matches.length > 1) {
      problems.add(`${path}.name`, `the form has ${matches.length} UI policies named ${def.name}`);
      continue;
    }
    const rec = matches[0];
    const condition = await conditionParts(def, path, input.known, problems);

    const fields: FieldMap = { short_description: def.name, applies_to: links.appliesTo };
    const compose: Record<string, ComposePart[]> = {};
    if (condition !== undefined) place(fields, compose, 'catalog_conditions', condition);
    if (def.onLoad !== undefined) fields['on_load'] = def.onLoad;
    if (def.reverseIfFalse !== undefined) fields['reverse_if_false'] = def.reverseIfFalse;
    const policyKey = `policy:${def.name}`;
    const label = def.name;
    if (rec === undefined) {
      // The platform drops a new action's link to its policy (PLAN.md Platform facts), so a
      // policy can only be made in the UI. Once it exists, builds can update it.
      problems.add(`${path}.name`, NEW_POLICY);
      policyPlan.create.push(label);
      writes.push({
        kind: 'uiPolicy',
        action: 'create',
        table: T.uiPolicy,
        name: label,
        fields,
        links: parentLink(links.policy),
        ...(Object.keys(compose).length === 0 ? {} : { compose }),
        produces: policyKey,
      });
    } else {
      const changes = diffFields(fields, rec);
      if (Object.keys(compose).length === 0 && Object.keys(changes).length === 0) {
        policyPlan.unchanged.push(label);
      } else {
        policyPlan.update.push(label);
        writes.push({
          kind: 'uiPolicy',
          action: 'update',
          table: T.uiPolicy,
          name: label,
          sysId: text(rec['sys_id']),
          fields: changes,
          ...(Object.keys(compose).length === 0 ? {} : { compose }),
        });
      }
    }

    // Actions, matched by variable within the policy
    const current = rec === undefined ? [] : actionsOf(text(rec['sys_id']));
    const seenActions = new Set<string>();
    for (const [ai, a] of def.actions.entries()) {
      const at = `${path}.actions[${ai}]`;
      const aLabel = `${def.name}/${a.variable}`;
      if (seenActions.has(a.variable)) {
        problems.add(`${at}.variable`, `${a.variable} has two actions in this policy`);
        continue;
      }
      seenActions.add(a.variable);
      if (a.visible === undefined && a.mandatory === undefined && a.readOnly === undefined) {
        problems.add(at, 'give at least one of visible, mandatory, readOnly');
      }
      const ref = lookupVariable(input.known, a.variable, `${at}.variable`, problems, true);
      if (ref === undefined) continue;
      const aFields: FieldMap = {
        variable: a.variable,
        visible: actionValue(a.visible),
        mandatory: actionValue(a.mandatory),
        disabled: actionValue(a.readOnly),
      };
      const aCompose: Record<string, ComposePart[]> = {};
      place(aFields, aCompose, 'catalog_variable', refParts(a.variable, ref));
      const have = current.filter((r) => actionName(r, nameById) === a.variable);
      if (have.length > 1) {
        problems.add(`${at}.variable`, `the policy has ${have.length} actions on ${a.variable}`);
        continue;
      }
      const hit = have[0];
      if (hit === undefined) {
        if (rec !== undefined) problems.add(at, NEW_ACTION);
        actionPlan.create.push(aLabel);
        writes.push({
          kind: 'uiPolicyAction',
          action: 'create',
          table: T.uiPolicyAction,
          name: aLabel,
          fields: rec === undefined ? aFields : { ...aFields, ui_policy: text(rec['sys_id']) },
          links: {
            ...parentLink(links.policy),
            ...(rec === undefined ? { ui_policy: policyKey } : {}),
          },
          ...(Object.keys(aCompose).length === 0 ? {} : { compose: aCompose }),
        });
        continue;
      }
      const changes = diffFields(aFields, hit);
      if (Object.keys(aCompose).length > 0 || 'catalog_variable' in changes) {
        problems.add(`${at}.variable`, ACTION_VARIABLE);
      }
      if (Object.keys(aCompose).length === 0 && Object.keys(changes).length === 0) {
        actionPlan.unchanged.push(aLabel);
      } else {
        actionPlan.update.push(aLabel);
        writes.push({
          kind: 'uiPolicyAction',
          action: 'update',
          table: T.uiPolicyAction,
          name: aLabel,
          sysId: text(hit['sys_id']),
          fields: changes,
          ...(Object.keys(aCompose).length === 0 ? {} : { compose: aCompose }),
        });
      }
    }
    for (const r of current) {
      const n = actionName(r, nameById);
      if (seenActions.has(n)) continue;
      const aLabel = `${def.name}/${n}`;
      if (input.removeUnlisted) {
        actionPlan.remove.push(aLabel);
        deletes.push(del('uiPolicyAction', T.uiPolicyAction, aLabel, text(r['sys_id'])));
      } else actionPlan.unmanaged.push(aLabel);
    }
  }
  for (const p of existing.policies) {
    const n = text(p['short_description']);
    if (listedPolicyNames.has(n)) continue;
    if (!removePolicies.has(n)) {
      policyPlan.unmanaged.push(n);
      continue;
    }
    if (!policyPlan.remove.includes(n)) policyPlan.remove.push(n);
    for (const a of actionsOf(text(p['sys_id']))) {
      const aLabel = `${n}/${actionName(a, nameById)}`;
      actionPlan.remove.push(aLabel);
      deletes.push(del('uiPolicyAction', T.uiPolicyAction, aLabel, text(a['sys_id'])));
    }
    deletes.push(del('uiPolicy', T.uiPolicy, n, text(p['sys_id'])));
  }

  // Client scripts
  const seenScripts = new Set<string>();
  for (const [index, def] of listedScripts.entries()) {
    const path = `clientScripts[${index}]`;
    if (seenScripts.has(def.name)) {
      problems.add(`${path}.name`, `client script ${def.name} is listed twice`);
    }
    seenScripts.add(def.name);
    const matches = existing.scripts.filter((s) => text(s['name']) === def.name);
    if (matches.length > 1) {
      problems.add(
        `${path}.name`,
        `the form has ${matches.length} client scripts named ${def.name}`,
      );
      continue;
    }
    const rec = matches[0];
    const fields: FieldMap = {
      name: def.name,
      type: def.type,
      script: def.script,
      applies_to: links.appliesTo,
    };
    const compose: Record<string, ComposePart[]> = {};
    if (def.type === 'onChange') {
      if (def.variable === undefined) {
        problems.add(`${path}.variable`, 'is needed for an onChange script');
      } else {
        const ref = lookupVariable(input.known, def.variable, `${path}.variable`, problems, false);
        if (ref !== undefined) place(fields, compose, 'cat_variable', refParts(def.variable, ref));
      }
    } else if (def.variable !== undefined) {
      problems.add(`${path}.variable`, 'only onChange scripts watch a variable');
    }
    // The platform drops `cat_variable` on Table API writes: an onChange script can be made in
    // the UI only; afterwards builds can update it as long as the watched variable stays.
    if (
      def.type === 'onChange' &&
      def.variable !== undefined &&
      (rec === undefined ||
        Object.keys(compose).length > 0 ||
        !same(fields['cat_variable'], rec['cat_variable']))
    ) {
      problems.add(`${path}.variable`, ON_CHANGE_VARIABLE);
    }
    if (def.uiType !== undefined) fields['ui_type'] = UI_TYPE_VALUE[def.uiType];
    else if (rec === undefined) fields['ui_type'] = UI_TYPE_VALUE.all;
    if (rec === undefined) {
      scriptPlan.create.push(def.name);
      writes.push({
        kind: 'clientScript',
        action: 'create',
        table: T.clientScript,
        name: def.name,
        fields,
        links: parentLink(links.script),
        ...(Object.keys(compose).length === 0 ? {} : { compose }),
      });
      continue;
    }
    const changes = diffFields(fields, rec);
    if (Object.keys(compose).length === 0 && Object.keys(changes).length === 0) {
      scriptPlan.unchanged.push(def.name);
    } else {
      scriptPlan.update.push(def.name);
      writes.push({
        kind: 'clientScript',
        action: 'update',
        table: T.clientScript,
        name: def.name,
        sysId: text(rec['sys_id']),
        fields: changes,
        ...(Object.keys(compose).length === 0 ? {} : { compose }),
      });
    }
  }
  for (const s of existing.scripts) {
    const n = text(s['name']);
    if (listedScriptNames.has(n)) continue;
    if (removeScripts.has(n)) {
      scriptPlan.remove.push(n);
      deletes.push(del('clientScript', T.clientScript, n, text(s['sys_id'])));
    } else scriptPlan.unmanaged.push(n);
  }

  // A variable this run deletes must not stay in use by a kept policy, action or script.
  if (input.removedVariables.size > 0) {
    const deleted = new Set(deletes.map((d) => d.sysId));
    const uses = (value: string): string[] =>
      idsIn(value).flatMap((id) => {
        const n = input.removedVariables.get(id);
        return n === undefined ? [] : [n];
      });
    for (const p of existing.policies) {
      if (deleted.has(text(p['sys_id']))) continue;
      const listed = listedPolicyNames.has(text(p['short_description']));
      const used = listed ? [] : uses(text(p['catalog_conditions']));
      for (const a of actionsOf(text(p['sys_id']))) {
        if (deleted.has(text(a['sys_id']))) continue;
        if (listed && seenActionNames(listedPolicies, p).has(actionName(a, nameById))) continue;
        used.push(...uses(text(a['catalog_variable'])));
      }
      for (const n of new Set(used)) {
        problems.add(
          'remove',
          `variable ${n} is deleted but UI policy ${text(p['short_description'])} still uses it; update or remove the policy too`,
        );
      }
    }
    for (const s of existing.scripts) {
      if (deleted.has(text(s['sys_id'])) || listedScriptNames.has(text(s['name']))) continue;
      for (const n of new Set(uses(text(s['cat_variable'])))) {
        problems.add(
          'remove',
          `variable ${n} is deleted but client script ${text(s['name'])} still watches it; update or remove the script too`,
        );
      }
    }
  }

  return { writes, deletes, byKind };
}

function seenActionNames(listed: readonly UiPolicyDef[], p: SnRecord): ReadonlySet<string> {
  const def = listed.find((d) => d.name === text(p['short_description']));
  return new Set(def?.actions.map((a) => a.variable) ?? []);
}

function del(kind: Op['kind'], table: string, name: string, sysId: string): Op {
  return { kind, action: 'delete', table, name, sysId };
}

// ---------------------------------------------------------------------------
// Export

const OPERATOR_PREFIXES: readonly string[] = [
  'ISNOTEMPTY',
  'ISEMPTY',
  'NOT LIKE',
  'LIKE',
  'NOT IN',
  '!=',
  'IN',
  '=',
];
const EXPORTABLE: ReadonlySet<string> = new Set([
  '=',
  '!=',
  'ISEMPTY',
  'ISNOTEMPTY',
  'LIKE',
  'NOT LIKE',
  'IN',
]);

/** A stored condition back as `when` and `match`, or the reason it can't be. */
export function parseCondition(
  stored: string,
  nameById: ReadonlyMap<string, string>,
): { when: Array<Record<string, unknown>>; match: 'all' | 'any' } | { reason: string } {
  const body = stored.trim().replace(/\^EQ$/, '');
  if (body === '') return { reason: 'it has no condition' };
  if (body.includes('^NQ')) return { reason: 'its condition has several OR groups (^NQ)' };
  const segments = body.split('^');
  const joins = new Set(segments.slice(1).map((s) => (s.startsWith('OR') ? 'any' : 'all')));
  if (joins.size > 1) return { reason: 'its condition mixes AND and OR' };
  const match = joins.has('any') ? 'any' : 'all';
  const when: Array<Record<string, unknown>> = [];
  for (const [i, raw] of segments.entries()) {
    const seg = i > 0 && raw.startsWith('OR') ? raw.slice(2) : raw;
    const m = /^IO:([0-9a-f]{32})(.*)$/s.exec(seg);
    if (m === null) return { reason: 'its condition names something other than a variable' };
    const name = nameById.get(m[1] as string);
    if (name === undefined) return { reason: 'its condition names a variable not on this form' };
    const rest = m[2] as string;
    const op = OPERATOR_PREFIXES.find((o) => rest.startsWith(o));
    if (op === undefined || !EXPORTABLE.has(op)) {
      return { reason: `its condition uses an operator v1 doesn't take (${rest.slice(0, 12)})` };
    }
    const value = rest.slice(op.length);
    when.push({
      variable: name,
      operator: op,
      ...(op === 'ISEMPTY' || op === 'ISNOTEMPTY' ? {} : { value }),
    });
  }
  return { when, match };
}

const UI_TYPE_BY_VALUE: ReadonlyMap<string, UiType> = new Map(
  (Object.entries(UI_TYPE_VALUE) as Array<[UiType, string]>).map(([k, v]) => [v, k]),
);

/** UI policies and client scripts in the definition shape; problems go to `notExpressible`. */
export function exportBehaviour(
  existing: ExistingBehaviour,
  nameById: ReadonlyMap<string, string>,
  notExpressible: string[],
): { uiPolicies: Array<Record<string, unknown>>; clientScripts: Array<Record<string, unknown>> } {
  const uiPolicies: Array<Record<string, unknown>> = [];
  const byOrder = [...existing.policies].sort(
    (a, b) =>
      (Number(text(a['order'])) || 0) - (Number(text(b['order'])) || 0) ||
      text(a['short_description']).localeCompare(text(b['short_description'])),
  );
  for (const p of byOrder) {
    const name = text(p['short_description']);
    const parsed = parseCondition(text(p['catalog_conditions']), nameById);
    if ('reason' in parsed) {
      notExpressible.push(`UI policy ${name}: ${parsed.reason}`);
      continue;
    }
    if (text(p['run_scripts']) === 'true') {
      notExpressible.push(`UI policy ${name}: its scripts (run_scripts) are not exported`);
    }
    if (text(p['active']) === 'false') notExpressible.push(`UI policy ${name} is inactive`);
    const actions: Array<Record<string, unknown>> = [];
    for (const a of existing.actions.filter((x) => text(x['ui_policy']) === text(p['sys_id']))) {
      const id = idsIn(text(a['catalog_variable']))[0];
      const variable = id === undefined ? undefined : nameById.get(id);
      if (variable === undefined) {
        notExpressible.push(`UI policy ${name}: an action on a variable not on this form`);
        continue;
      }
      const out: Record<string, unknown> = { variable };
      for (const [field, key] of [
        ['visible', 'visible'],
        ['mandatory', 'mandatory'],
        ['disabled', 'readOnly'],
      ] as const) {
        const v = text(a[field]);
        if (v === 'true' || v === 'false') out[key] = v === 'true';
      }
      if (Object.keys(out).length === 1) {
        notExpressible.push(`UI policy ${name}: the action on ${variable} leaves everything alone`);
        continue;
      }
      actions.push(out);
    }
    if (actions.length === 0) {
      notExpressible.push(`UI policy ${name}: no actions`);
      continue;
    }
    uiPolicies.push({
      name,
      when: parsed.when,
      ...(parsed.match === 'any' ? { match: 'any' } : {}),
      ...(text(p['on_load']) === 'false' ? { onLoad: false } : {}),
      ...(text(p['reverse_if_false']) === 'false' ? { reverseIfFalse: false } : {}),
      actions,
    });
  }

  const clientScripts: Array<Record<string, unknown>> = [];
  for (const s of existing.scripts) {
    const name = text(s['name']);
    const type = text(s['type']);
    if (type !== 'onLoad' && type !== 'onChange' && type !== 'onSubmit') {
      notExpressible.push(`client script ${name}: type ${type}`);
      continue;
    }
    const out: Record<string, unknown> = { name, type };
    if (type === 'onChange') {
      const id = idsIn(text(s['cat_variable']))[0];
      const variable = id === undefined ? undefined : nameById.get(id);
      if (variable === undefined) {
        notExpressible.push(`client script ${name}: watches a variable not on this form`);
        continue;
      }
      out['variable'] = variable;
    }
    out['script'] = text(s['script']);
    out['uiType'] = UI_TYPE_BY_VALUE.get(text(s['ui_type']) || UI_TYPE_VALUE.desktop) ?? 'desktop';
    clientScripts.push(out);
  }
  return { uiPolicies, clientScripts };
}
