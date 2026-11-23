/** `atf_test_list`, `atf_test_get`, `atf_test_create` and `atf_test_update` (SPEC §11.6). */
import * as z from 'zod/v4';
import { assertTiers } from '../../permissions/tiers.js';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import {
  encodeInputs,
  inputsOf,
  loadStepConfig,
  missingMandatory,
  readStepValues,
  runsScript,
  type EncodedValue,
  type StepConfigDef,
} from '../../sn/atf-inputs.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { applyUpdateSetPlan, verifyLanding } from '../../sn/update-set-guard.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import {
  displayValueInput,
  fieldsInput,
  limitInput,
  offsetInput,
  resultBase,
} from '../generic/common.js';
import { getRecord, queryRecords } from '../generic/index.js';
import { planFor } from '../dev/artifacts.js';
import {
  ATF_ROLES,
  LINK_TABLE,
  MAX_STEPS_PER_CALL,
  MAX_VALUE_CHARS,
  TEST_TABLE,
  inputsForbiddenError,
  inputsInput,
  insert,
  nameOrIdArg,
  orderOf,
  patch,
  resolveByName,
  stepsOf,
  sysIdArg,
  text,
  updateSetIdInput,
  type InputsArg,
} from './common.js';
import { StepInputsRefused, createStep } from './steps.js';

const nameInput = z.string().min(1).max(100).describe('Test name.');
const descriptionInput = z.string().max(4000).optional().describe('Test description.');

// ---------------------------------------------------------------------------
// atf_test_list

export const atfTestList = defineTool({
  name: 'atf_test_list',
  title: 'List ATF tests',
  description:
    'Find ATF tests. text matches the name; active filters on the active flag; suiteId (sys_id) lists only the tests linked to that suite. Steps are not included: use atf_test_get.',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words in the test name.'),
    active: z.boolean().optional().describe('Only active (true) or inactive (false) tests.'),
    suiteId: sysIdArg('suite').optional().describe('Only tests linked to this suite (sys_id).'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    let inSuite = '';
    if (args.suiteId !== undefined) {
      const client = await ctx.instance.client();
      const { records } = await listRecords(client, LINK_TABLE, {
        query: `test_suite=${args.suiteId}`,
        fields: ['test'],
        limit: 1000,
      });
      const ids = [...new Set(records.map((r) => text(r, 'test')).filter((id) => id !== ''))];
      if (ids.length === 0) {
        return { ...resultBase(ctx), table: TEST_TABLE, count: 0, records: [] };
      }
      inSuite = `sys_idIN${ids.join(',')}`;
    }
    const query = joinAnd(
      inSuite,
      args.text === undefined || args.text.trim() === ''
        ? ''
        : condition('name', 'LIKE', args.text.trim(), 'text'),
      args.active === undefined ? '' : `active=${String(args.active)}`,
    );
    return queryRecords(ctx, {
      table: TEST_TABLE,
      query,
      orderBy: { field: 'name' },
      fields: args.fields ?? ['sys_id', 'name', 'description', 'active', 'sys_updated_on'],
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});

// ---------------------------------------------------------------------------
// atf_test_get

export const atfTestGet = defineTool({
  name: 'atf_test_get',
  title: 'Get an ATF test',
  description:
    'Get one ATF test (by sys_id or exact name) with its steps in order: step sys_id, order, active, description, step type and input values (booleans as true/false, field values as an object, conditions as an encoded query). Values over 4000 characters are cut (truncatedInputs).',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    id: nameOrIdArg('test'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const test = await resolveByName(ctx, TEST_TABLE, 'test', args.id, 'id');
    const record = await getRecord(ctx, {
      table: TEST_TABLE,
      sysId: test.sysId,
      fields: [
        'sys_id',
        'name',
        'description',
        'active',
        'fail_on_server_error',
        'enable_parameterized_testing',
        'sys_scope',
        'sys_updated_on',
      ],
    });
    const steps = await stepsOf(ctx, test.sysId, [
      'active',
      'description',
      'step_config',
      'step_config.name',
    ]);
    const ids = steps.map((s) => text(s, 'sys_id'));
    const values = await readStepValues(client, ids);
    return {
      ...resultBase(ctx),
      sysId: test.sysId,
      record,
      stepCount: steps.length,
      steps: steps.map((s) => {
        const id = text(s, 'sys_id');
        const { inputs, truncated } = inputsOf(values, id, MAX_VALUE_CHARS);
        return {
          sysId: id,
          order: orderOf(s),
          active: text(s, 'active') !== 'false',
          description: text(s, 'description'),
          stepConfig: { sysId: text(s, 'step_config'), name: text(s, 'step_config.name') },
          inputs,
          ...(truncated.length === 0 ? {} : { truncatedInputs: truncated }),
        };
      }),
    };
  },
});

// ---------------------------------------------------------------------------
// atf_test_create

const stepInput = z.object({
  stepConfig: nameOrIdArg('step config (step type), e.g. Record Insert,'),
  inputs: inputsInput,
  description: z.string().max(4000).optional().describe('Step description.'),
});

/** Re-throws a step's validation error with the step index in the argument. */
function atStep(index: number, err: unknown): never {
  if (err instanceof ValidationError) {
    throw new SnError('VALIDATION_ERROR', `steps[${index}].${err.message}`, {
      data: { argument: `steps[${index}].${err.argument}` },
    });
  }
  if (err instanceof SnError && !['AUTH_FAILED', 'AUTH_REQUIRED'].includes(err.code)) {
    throw new SnError(err.code, `steps[${index}]: ${err.message}`, {
      ...(err.hint === undefined ? {} : { hint: err.hint }),
      data: { ...(err.data ?? {}), step: index },
    });
  }
  throw err;
}

export const atfTestCreate = defineTool({
  name: 'atf_test_create',
  title: 'Create an ATF test',
  description:
    'Create an ATF test, optionally with up to 30 steps applied in order (each { stepConfig, inputs, description }). Everything is validated first; if a step then fails, the result says what was created. Writing step values needs the ATF step value ACLs (else ATF_INPUTS_FORBIDDEN). Script steps need the elevated tier. Refused on the Default update set.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    name: nameInput,
    description: descriptionInput,
    active: z.boolean().optional().describe('Whether the test is active (default true).'),
    steps: z
      .array(stepInput)
      .max(MAX_STEPS_PER_CALL)
      .optional()
      .describe('Steps to add, in order.'),
    updateSetId: updateSetIdInput,
  }),
  summary: (args) => ({
    action: 'Create an ATF test',
    target: `test "${args.name}"`,
    changes: (args.steps ?? []).map((s, i) => `step ${i + 1} → ${s.stepConfig}`),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const planned: Array<{ config: StepConfigDef; values: EncodedValue[]; description?: string }> =
      [];
    for (const [i, step] of (args.steps ?? []).entries()) {
      try {
        const config = await loadStepConfig(client, step.stepConfig, 'stepConfig');
        const values = await encodeInputs(client, config, (step.inputs ?? {}) as InputsArg, {
          requireMandatory: true,
          testSteps: new Set(),
        });
        planned.push({
          config,
          values,
          ...(step.description === undefined ? {} : { description: step.description }),
        });
      } catch (err) {
        atStep(i, err);
      }
    }
    if (planned.some((p) => runsScript(p.config))) {
      assertTiers(ctx.instance.tierState, ['elevated']);
    }
    const plan = await planFor(ctx, args.updateSetId);
    const switched = await applyUpdateSetPlan(client, plan);

    const testId = await insert(ctx, TEST_TABLE, {
      name: args.name,
      ...(args.description === undefined ? {} : { description: args.description }),
      active: args.active ?? true,
    });
    const landing = await verifyLanding(client, TEST_TABLE, testId, plan);
    const created: Array<{ sysId: string; order: number; stepConfig: string }> = [];
    for (const [i, p] of planned.entries()) {
      try {
        const step = await createStep(ctx, testId, p.config, p.values, i + 1, p.description);
        created.push({ sysId: step.stepId, order: i + 1, stepConfig: p.config.name });
      } catch (err) {
        const partial = { testId, testCreated: true, stepsCreated: created, failedStep: i };
        if (err instanceof StepInputsRefused) {
          throw inputsForbiddenError(err.refusal, err.stepId, err.stepDeleted, partial);
        }
        if (err instanceof SnError) {
          throw new SnError(err.code, `steps[${i}]: ${err.message}`, {
            ...(err.httpStatus === undefined ? {} : { httpStatus: err.httpStatus }),
            ...(err.snError === undefined ? {} : { snError: err.snError }),
            ...(err.hint === undefined ? {} : { hint: err.hint }),
            data: { ...(err.data ?? {}), ...partial },
          });
        }
        throw err;
      }
    }
    const values = await readStepValues(
      client,
      created.map((c) => c.sysId),
    );
    const incomplete = created
      .map((c, i) => ({
        step: i,
        stepId: c.sysId,
        missing: missingMandatory((planned[i] as (typeof planned)[number]).config, values, c.sysId),
      }))
      .filter((x) => x.missing.length > 0);
    return {
      ...resultBase(ctx),
      sysId: testId,
      name: args.name,
      steps: created,
      ...(incomplete.length === 0 ? {} : { incompleteSteps: incomplete }),
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
  },
});

// ---------------------------------------------------------------------------
// atf_test_update

export const atfTestUpdate = defineTool({
  name: 'atf_test_update',
  title: 'Update an ATF test',
  description:
    'Update the name, description, active flag or fail_on_server_error of one ATF test (by sys_id or exact name). Steps are changed with the atf_step_* tools. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    id: nameOrIdArg('test'),
    fields: z
      .object({
        name: nameInput.optional().describe('New test name.'),
        description: z.string().max(4000).optional().describe('Test description.'),
        active: z.boolean().optional().describe('Whether the test is active.'),
        fail_on_server_error: z
          .boolean()
          .optional()
          .describe('Fail the test when a server error is logged while it runs.'),
      })
      .strict()
      .describe('The test fields to change.'),
  }),
  summary: (args) => ({
    action: 'Update an ATF test',
    target: `test ${args.id}`,
    changes: Object.entries(args.fields).map(([k, v]) => `${k} → ${String(v)}`),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const fields = Object.fromEntries(
      Object.entries(args.fields).filter(([, v]) => v !== undefined),
    );
    if (Object.keys(fields).length === 0) {
      throw new ValidationError('fields', 'must name at least one field');
    }
    const client = await ctx.instance.client();
    const test = await resolveByName(ctx, TEST_TABLE, 'test', args.id, 'id');
    const plan = await planFor(ctx, undefined);
    await patch(ctx, TEST_TABLE, test.sysId, fields);
    const landing = await verifyLanding(client, TEST_TABLE, test.sysId, plan);
    return {
      ...resultBase(ctx),
      sysId: test.sysId,
      fieldsChanged: Object.keys(fields),
      ...landing,
    };
  },
});
