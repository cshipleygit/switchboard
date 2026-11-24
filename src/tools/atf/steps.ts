/**
 * `atf_step_add`, `atf_step_update`, `atf_step_remove` and `atf_step_reorder` (SPEC §11.2,
 * §11.3, §11.6), plus the step creation used by `atf_test_create`. Tier `atf`; steps of a config
 * with a script-typed input also need `elevated`. Every write follows the update-set
 * discipline (SPEC §8.13).
 */
import * as z from 'zod/v4';
import { assertTiers } from '../../permissions/tiers.js';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import {
  InputsForbidden,
  encodeInputs,
  inputsOf,
  loadStepConfig,
  missingMandatory,
  readStepValues,
  runsScript,
  hasStepRef,
  removeStepMappings,
  writeStepMappings,
  writeStepValues,
  type EncodedValue,
  type StepConfigDef,
} from '../../sn/atf-inputs.js';
import { SnError } from '../../sn/errors.js';
import { applyUpdateSetPlan, verifyLanding } from '../../sn/update-set-guard.js';
import { ValidationError } from '../../validation/errors.js';
import { resultBase } from '../generic/common.js';
import { readExisting } from '../generic/write-common.js';
import { planFor } from '../dev/artifacts.js';
import {
  ATF_ROLES,
  MAX_VALUE_CHARS,
  STEP_TABLE,
  TEST_TABLE,
  inputsForbiddenError,
  inputsInput,
  insert,
  nameOrIdArg,
  orderOf,
  patch,
  remove,
  resolveByName,
  stepsOf,
  sysIdArg,
  text,
  updateSetIdInput,
  type InputsArg,
} from './common.js';

const descriptionInput = z.string().max(4000).optional().describe('Step description.');

/** Script steps run code on the instance: `atf` and `elevated` (SPEC §6.1). */
export function assertScriptTier(ctx: ToolContext, config: StepConfigDef): void {
  if (runsScript(config)) assertTiers(ctx.instance.tierState, ['elevated']);
}

/** Thrown by `createStep` when the values were refused; the new step is already removed. */
export class StepInputsRefused extends Error {
  constructor(
    readonly refusal: InputsForbidden,
    readonly stepId: string,
    readonly stepDeleted: boolean,
  ) {
    super('step inputs refused');
    this.name = 'StepInputsRefused';
  }
}

/**
 * After value rows are written through the Table API, the platform keeps using the step's
 * inputs as they were when the step was last saved (defaults, right after an insert): the form
 * shows them empty, the generated description and `table` stay stale, and at run time step
 * output references such as `{{step['<id>'].record_id}}` are not substituted. A real update of
 * the `sys_atf_step` record refreshes them; an update that changes nothing (or only the
 * description, which the platform regenerates) does not (PDI, 2026-11-23, M21).
 */
export async function refreshStep(
  ctx: ToolContext,
  stepId: string,
  active: boolean,
): Promise<void> {
  await patch(ctx, STEP_TABLE, stepId, { active: !active });
  await patch(ctx, STEP_TABLE, stepId, { active });
}

/**
 * Inserts a step (the platform creates its value rows with defaults), then writes the values.
 * With values to write, the step is inserted inactive and switched on afterwards: that update
 * makes the platform pick the values up (see `refreshStep`). When a value write is refused
 * (403), the step just created is deleted again.
 */
export async function createStep(
  ctx: ToolContext,
  testId: string,
  config: StepConfigDef,
  values: readonly EncodedValue[],
  order: number,
  description: string | undefined,
): Promise<{ stepId: string; written: readonly string[] }> {
  const stepId = await insert(ctx, STEP_TABLE, {
    test: testId,
    step_config: config.sysId,
    order,
    active: values.length === 0,
    ...(description === undefined ? {} : { description }),
  });
  const client = await ctx.instance.client();
  try {
    const result = await writeStepValues(client, stepId, values);
    if (values.some((v) => hasStepRef(v.value))) {
      await writeStepMappings(client, stepId, config.sysId, values);
    }
    if (values.length > 0) await patch(ctx, STEP_TABLE, stepId, { active: true });
    return { stepId, written: result.written };
  } catch (err) {
    if (err instanceof InputsForbidden) {
      let deleted = true;
      try {
        await remove(ctx, STEP_TABLE, stepId);
      } catch (cleanup) {
        if (
          cleanup instanceof SnError &&
          (cleanup.code === 'AUTH_FAILED' || cleanup.code === 'AUTH_REQUIRED')
        ) {
          throw cleanup;
        }
        deleted = false;
      }
      throw new StepInputsRefused(err, stepId, deleted);
    }
    if (err instanceof SnError) {
      throw new SnError(err.code, err.message, {
        ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }),
        ...(err.snError === undefined ? {} : { snError: err.snError }),
        ...(err.hint === undefined ? {} : { hint: err.hint }),
        data: { ...(err.data ?? {}), stepId, stepCreated: true },
      });
    }
    throw err;
  }
}

/** Renumbers `ordered` to 1..n, PATCHing only steps whose order changes. */
async function renumber(ctx: ToolContext, ordered: readonly { id: string; order: number }[]) {
  const changed: string[] = [];
  for (const [i, s] of ordered.entries()) {
    if (s.order === i + 1) continue;
    await patch(ctx, STEP_TABLE, s.id, { order: i + 1 });
    changed.push(s.id);
  }
  return changed;
}

/** The step's stored values, decoded, and the mandatory inputs still empty. */
async function readBack(ctx: ToolContext, config: StepConfigDef, stepId: string) {
  const client = await ctx.instance.client();
  const values = await readStepValues(client, [stepId]);
  const { inputs, truncated } = inputsOf(values, stepId, MAX_VALUE_CHARS);
  return {
    inputs,
    ...(truncated.length === 0 ? {} : { truncatedInputs: truncated }),
    missing: missingMandatory(config, values, stepId),
  };
}

function incomplete(stepId: string, missing: readonly string[], data: Record<string, unknown>) {
  return new SnError(
    'ATF_STEP_INCOMPLETE',
    `The step was saved, but mandatory inputs are still empty: ${missing.join(', ')}`,
    {
      hint: 'Set them with atf_step_update (inputs), or remove the step.',
      data: { stepId, missing, ...data },
    },
  );
}

// ---------------------------------------------------------------------------
// atf_step_add

export const atfStepAdd = defineTool({
  name: 'atf_step_add',
  title: 'Add an ATF step',
  description:
    'Add a step to a test with its input values (atf_step_config_get lists them). Appends unless order is given (later steps move down). Writing values needs the ATF step value ACLs: without them the new step is removed and ATF_INPUTS_FORBIDDEN is returned. Script steps also need the elevated tier. Uses the current update set.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    testId: nameOrIdArg('test'),
    stepConfig: nameOrIdArg('step config (step type), e.g. Record Insert,'),
    inputs: inputsInput,
    order: z
      .number()
      .int()
      .min(1)
      .max(10_000)
      .optional()
      .describe('Position (1 = first). Steps at or after it move down by one. Default: last.'),
    description: descriptionInput,
    updateSetId: updateSetIdInput,
  }),
  summary: (args) => ({
    action: 'Add an ATF step',
    target: `test ${args.testId}`,
    changes: [
      `step type → ${args.stepConfig}`,
      ...Object.keys(args.inputs ?? {}).map((k) => `input ${k}`),
    ],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const test = await resolveByName(ctx, TEST_TABLE, 'test', args.testId, 'testId');
    const config = await loadStepConfig(client, args.stepConfig);
    const existing = await stepsOf(ctx, test.sysId);
    const values = await encodeInputs(client, config, (args.inputs ?? {}) as InputsArg, {
      requireMandatory: true,
      testSteps: new Set(existing.map((s) => text(s, 'sys_id'))),
    });
    assertScriptTier(ctx, config);
    const plan = await planFor(ctx, args.updateSetId);
    const switched = await applyUpdateSetPlan(client, plan);

    const last = existing.reduce((m, s) => Math.max(m, orderOf(s)), 0);
    const order = args.order === undefined ? last + 1 : Math.min(args.order, last + 1);
    let created: { stepId: string; written: readonly string[] };
    try {
      created = await createStep(ctx, test.sysId, config, values, order, args.description);
    } catch (err) {
      if (err instanceof StepInputsRefused) {
        throw inputsForbiddenError(err.refusal, err.stepId, err.stepDeleted, {
          testId: test.sysId,
        });
      }
      throw err;
    }
    // Make room after the insert, so a refused value write leaves the order untouched.
    const moved = existing
      .filter((s) => orderOf(s) >= order)
      .sort((a, b) => orderOf(b) - orderOf(a));
    for (const s of moved)
      await patch(ctx, STEP_TABLE, text(s, 'sys_id'), { order: orderOf(s) + 1 });

    const landing = await verifyLanding(client, STEP_TABLE, created.stepId, plan);
    const back = await readBack(ctx, config, created.stepId);
    const result = {
      ...resultBase(ctx),
      testId: test.sysId,
      stepId: created.stepId,
      order,
      stepConfig: { sysId: config.sysId, name: config.name },
      inputsWritten: created.written,
      ...(moved.length === 0 ? {} : { stepsMoved: moved.length }),
      inputs: back.inputs,
      ...('truncatedInputs' in back ? { truncatedInputs: back.truncatedInputs } : {}),
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
    if (back.missing.length > 0) throw incomplete(created.stepId, back.missing, result);
    return result;
  },
});

// ---------------------------------------------------------------------------
// atf_step_update

export const atfStepUpdate = defineTool({
  name: 'atf_step_update',
  title: 'Update an ATF step',
  description:
    'Change some input values, the description or the active flag of one step; inputs not named keep their values. Writing values needs the ATF step value ACLs (else ATF_INPUTS_FORBIDDEN and nothing changes). Script steps also need the elevated tier. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    stepId: sysIdArg('step'),
    inputs: inputsInput,
    description: descriptionInput,
    active: z.boolean().optional().describe('Turn the step on (true) or off (false).'),
  }),
  summary: (args) => ({
    action: 'Update an ATF step',
    target: `sys_atf_step ${args.stepId}`,
    changes: [
      ...Object.keys(args.inputs ?? {}).map((k) => `input ${k}`),
      ...(args.description === undefined ? [] : ['description']),
      ...(args.active === undefined ? [] : [`active → ${String(args.active)}`]),
    ],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const inputs = (args.inputs ?? {}) as InputsArg;
    if (
      Object.keys(inputs).length === 0 &&
      args.description === undefined &&
      args.active === undefined
    ) {
      throw new ValidationError('inputs', 'give inputs, description or active to change');
    }
    const client = await ctx.instance.client();
    const step = await readExisting(ctx, STEP_TABLE, args.stepId, [
      'sys_id',
      'test',
      'step_config',
      'active',
    ]);
    const config = await loadStepConfig(client, text(step, 'step_config'));
    const others = await stepsOf(ctx, text(step, 'test'));
    const values = await encodeInputs(client, config, inputs, {
      requireMandatory: false,
      testSteps: new Set(others.map((s) => text(s, 'sys_id')).filter((id) => id !== args.stepId)),
      stored: async () =>
        Object.fromEntries(
          (await readStepValues(client, [args.stepId], false)).map((v) => [v.element, v.value]),
        ),
    });
    assertScriptTier(ctx, config);
    const plan = await planFor(ctx, undefined);
    let written: readonly string[];
    try {
      written = (await writeStepValues(client, args.stepId, values)).written;
      const mapped =
        values.length === 0
          ? []
          : await writeStepMappings(client, args.stepId, config.sysId, values);
      written = [...new Set([...written, ...mapped])];
    } catch (err) {
      if (err instanceof InputsForbidden) throw inputsForbiddenError(err, args.stepId, false);
      throw err;
    }
    const fields = {
      ...(args.description === undefined ? {} : { description: args.description }),
      ...(args.active === undefined ? {} : { active: args.active }),
    };
    const wasActive = text(step, 'active') === 'true';
    // New values only take effect after a real update of the step (see refreshStep): a changed
    // active flag is one; otherwise switch it off and back on.
    const activeChanges = args.active !== undefined && args.active !== wasActive;
    if (written.length > 0 && !activeChanges) {
      await refreshStep(ctx, args.stepId, args.active ?? wasActive);
    }
    if (Object.keys(fields).length > 0) await patch(ctx, STEP_TABLE, args.stepId, fields);
    const landing =
      written.length === 0 && Object.keys(fields).length === 0
        ? {}
        : await verifyLanding(client, STEP_TABLE, args.stepId, plan);
    const back = await readBack(ctx, config, args.stepId);
    const result = {
      ...resultBase(ctx),
      stepId: args.stepId,
      testId: text(step, 'test'),
      stepConfig: { sysId: config.sysId, name: config.name },
      inputsWritten: written,
      fieldsChanged: Object.keys(fields),
      inputs: back.inputs,
      ...('truncatedInputs' in back ? { truncatedInputs: back.truncatedInputs } : {}),
      ...landing,
    };
    if (back.missing.length > 0) throw incomplete(args.stepId, back.missing, result);
    return result;
  },
});

// ---------------------------------------------------------------------------
// atf_step_remove

export const atfStepRemove = defineTool({
  name: 'atf_step_remove',
  title: 'Remove an ATF step',
  description:
    'Delete one step from its test (its input values go with it) and renumber the remaining steps 1..n. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    stepId: sysIdArg('step'),
  }),
  summary: (args) => ({
    action: 'Delete an ATF step and its input values',
    target: `sys_atf_step ${args.stepId}`,
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const step = await readExisting(ctx, STEP_TABLE, args.stepId, ['sys_id', 'test']);
    const testId = text(step, 'test');
    const plan = await planFor(ctx, undefined);
    await remove(ctx, STEP_TABLE, args.stepId);
    const mappings = await removeStepMappings(client, args.stepId);
    const rest = (await stepsOf(ctx, testId)).filter((s) => text(s, 'sys_id') !== args.stepId);
    const renumbered = await renumber(
      ctx,
      rest.map((s) => ({ id: text(s, 'sys_id'), order: orderOf(s) })),
    );
    const landing = await verifyLanding(client, STEP_TABLE, args.stepId, plan);
    const left = await readStepValues(client, [args.stepId]);
    return {
      ...resultBase(ctx),
      deleted: true,
      stepId: args.stepId,
      testId,
      stepsRenumbered: renumbered.length,
      ...(left.length === 0 ? {} : { valuesLeft: left.length }),
      ...(mappings.deleted === 0 ? {} : { mappingsDeleted: mappings.deleted }),
      ...(mappings.left === 0 ? {} : { mappingsLeft: mappings.left }),
      ...landing,
    };
  },
});

// ---------------------------------------------------------------------------
// atf_step_reorder

export const atfStepReorder = defineTool({
  name: 'atf_step_reorder',
  title: 'Reorder ATF steps',
  description:
    'Put the steps of a test in a new order: stepIds is the complete list of the test step sys_ids in the order wanted (atf_test_get shows them). Steps are renumbered 1..n; only changed steps are written. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    testId: nameOrIdArg('test'),
    stepIds: z
      .array(sysIdArg('step'))
      .min(1)
      .max(1000)
      .describe('Every step sys_id of the test, in the new order.'),
  }),
  summary: (args) => ({
    action: 'Reorder ATF steps',
    target: `test ${args.testId}`,
    changes: [`${args.stepIds.length} steps in a new order`],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const test = await resolveByName(ctx, TEST_TABLE, 'test', args.testId, 'testId');
    const steps = await stepsOf(ctx, test.sysId);
    const current = new Map(steps.map((s) => [text(s, 'sys_id'), orderOf(s)]));
    if (new Set(args.stepIds).size !== args.stepIds.length) {
      throw new ValidationError('stepIds', 'lists a step more than once');
    }
    const unknown = args.stepIds.filter((id) => !current.has(id));
    const missing = [...current.keys()].filter((id) => !args.stepIds.includes(id));
    if (unknown.length > 0 || missing.length > 0) {
      throw new SnError(
        'VALIDATION_ERROR',
        'stepIds: must list every step of the test exactly once',
        { data: { argument: 'stepIds', notInTest: unknown, missing } },
      );
    }
    const plan = await planFor(ctx, undefined);
    const changed = await renumber(
      ctx,
      args.stepIds.map((id) => ({ id, order: current.get(id) ?? 0 })),
    );
    const landing =
      changed[0] === undefined ? {} : await verifyLanding(client, STEP_TABLE, changed[0], plan);
    return {
      ...resultBase(ctx),
      testId: test.sysId,
      stepsChanged: changed.length,
      order: args.stepIds.map((id, i) => ({ sysId: id, order: i + 1 })),
      ...landing,
    };
  },
});
