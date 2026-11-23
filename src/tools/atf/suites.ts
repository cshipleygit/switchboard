/**
 * `atf_suite_list`, `atf_suite_get`, `atf_suite_create`, `atf_suite_add_tests` and
 * `atf_suite_remove_test` (SPEC §11.3, §11.6). Tests join suites only through
 * `sys_atf_test_suite_test` rows; suites nest through `parent`.
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import type { SnRecord } from '../../sn/shape.js';
import {
  applyUpdateSetPlan,
  verifyLanding,
  type UpdateSetPlan,
} from '../../sn/update-set-guard.js';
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
  MAX_TESTS_PER_CALL,
  SUITE_TABLE,
  TEST_TABLE,
  insert,
  nameOrIdArg,
  orderOf,
  remove,
  resolveByName,
  sysIdArg,
  text,
  updateSetIdInput,
} from './common.js';

const testIdsInput = z
  .array(sysIdArg('test'))
  .min(1)
  .max(MAX_TESTS_PER_CALL)
  .describe('Test sys_ids, in the order they should run.');

async function linksOf(ctx: ToolContext, suiteId: string): Promise<SnRecord[]> {
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, LINK_TABLE, {
    query: `test_suite=${suiteId}^ORDERBYorder`,
    fields: ['sys_id', 'test', 'test.name', 'order', 'abort_on_failure'],
    limit: 1000,
  });
  return records;
}

/** Checks every id is an existing test. `NOT_FOUND` names the missing ones. */
async function assertTestsExist(ctx: ToolContext, ids: readonly string[]): Promise<void> {
  if (new Set(ids).size !== ids.length) {
    throw new ValidationError('testIds', 'lists a test more than once');
  }
  const client = await ctx.instance.client();
  const { records } = await listRecords(client, TEST_TABLE, {
    query: `sys_idIN${ids.join(',')}`,
    fields: ['sys_id'],
    limit: ids.length,
  });
  const found = new Set(records.map((r) => text(r, 'sys_id')));
  const missing = ids.filter((id) => !found.has(id));
  if (missing.length > 0) {
    throw new SnError('NOT_FOUND', `testIds: ${missing.length} test(s) not found`, {
      data: { argument: 'testIds', missing },
    });
  }
}

/** Links the tests not linked yet, after the last link; reports those already there. */
async function linkTests(
  ctx: ToolContext,
  suiteId: string,
  ids: readonly string[],
  abortOnFailure: boolean | undefined,
  plan: UpdateSetPlan,
) {
  const client = await ctx.instance.client();
  const links = await linksOf(ctx, suiteId);
  const existing = new Map(links.map((l) => [text(l, 'test'), l]));
  let order = links.reduce((m, l) => Math.max(m, orderOf(l)), 0);
  const added: Array<{ testId: string; linkId: string; order: number }> = [];
  const alreadyLinked: Array<{ testId: string; linkId: string; order: number }> = [];
  for (const testId of ids) {
    const link = existing.get(testId);
    if (link !== undefined) {
      alreadyLinked.push({ testId, linkId: text(link, 'sys_id'), order: orderOf(link) });
      continue;
    }
    order += 1;
    const linkId = await insert(ctx, LINK_TABLE, {
      test_suite: suiteId,
      test: testId,
      order,
      ...(abortOnFailure === undefined ? {} : { abort_on_failure: abortOnFailure }),
    });
    added.push({ testId, linkId, order });
  }
  const landing =
    added[0] === undefined ? {} : await verifyLanding(client, LINK_TABLE, added[0].linkId, plan);
  return { added, alreadyLinked, landing };
}

// ---------------------------------------------------------------------------
// Reads

export const atfSuiteList = defineTool({
  name: 'atf_suite_list',
  title: 'List ATF test suites',
  description:
    'Find ATF test suites. text matches the name; parentId (sys_id) lists the child suites of one suite. Use atf_suite_get for the tests in a suite.',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words in the suite name.'),
    parentId: sysIdArg('parent suite')
      .optional()
      .describe('The parent suite sys_id (32 hex characters).'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) =>
    queryRecords(ctx, {
      table: SUITE_TABLE,
      query: joinAnd(
        args.text === undefined || args.text.trim() === ''
          ? ''
          : condition('name', 'LIKE', args.text.trim(), 'text'),
        args.parentId === undefined ? '' : `parent=${args.parentId}`,
      ),
      orderBy: { field: 'name' },
      fields: args.fields ?? ['sys_id', 'name', 'description', 'active', 'parent'],
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    }),
});

export const atfSuiteGet = defineTool({
  name: 'atf_suite_get',
  title: 'Get an ATF test suite',
  description:
    'Get one ATF test suite (by sys_id or exact name) with its tests in run order (test sys_id, name, order, abort_on_failure, link sys_id) and its child suites.',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    id: nameOrIdArg('suite'),
  }),
  handler: async (args, ctx) => {
    const suite = await resolveByName(ctx, SUITE_TABLE, 'suite', args.id, 'id');
    const record = await getRecord(ctx, {
      table: SUITE_TABLE,
      sysId: suite.sysId,
      fields: ['sys_id', 'name', 'description', 'active', 'parent', 'sys_scope', 'sys_updated_on'],
    });
    const links = await linksOf(ctx, suite.sysId);
    const client = await ctx.instance.client();
    const children = await listRecords(client, SUITE_TABLE, {
      query: `parent=${suite.sysId}^ORDERBYname`,
      fields: ['sys_id', 'name', 'active'],
      limit: 200,
    });
    return {
      ...resultBase(ctx),
      sysId: suite.sysId,
      record,
      testCount: links.length,
      tests: links.map((l) => ({
        testId: text(l, 'test'),
        name: text(l, 'test.name'),
        order: orderOf(l),
        abortOnFailure: text(l, 'abort_on_failure') === 'true',
        linkId: text(l, 'sys_id'),
      })),
      childSuites: children.records.map((c) => ({
        sysId: text(c, 'sys_id'),
        name: text(c, 'name'),
        active: text(c, 'active') !== 'false',
      })),
    };
  },
});

// ---------------------------------------------------------------------------
// Writes

export const atfSuiteCreate = defineTool({
  name: 'atf_suite_create',
  title: 'Create an ATF test suite',
  description:
    'Create an ATF test suite, optionally as a child of parentId and with tests linked in the order of testIds. Refused on the Default update set (DEFAULT_UPDATE_SET); reports where the change landed. Run it later with atf_suite_run.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    name: z.string().min(1).max(100).describe('Suite name.'),
    description: z.string().max(4000).optional().describe('Suite description.'),
    parentId: sysIdArg('parent suite')
      .optional()
      .describe('The parent suite sys_id (32 hex characters).'),
    testIds: testIdsInput
      .optional()
      .describe('Test sys_ids to link, in the order they should run.'),
    updateSetId: updateSetIdInput,
  }),
  summary: (args) => ({
    action: 'Create an ATF test suite',
    target: `suite "${args.name}"`,
    changes: [
      ...(args.parentId === undefined ? [] : [`parent → ${args.parentId}`]),
      ...(args.testIds === undefined ? [] : [`${args.testIds.length} tests linked`]),
    ],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    if (args.parentId !== undefined) {
      await getRecord(ctx, { table: SUITE_TABLE, sysId: args.parentId, fields: ['sys_id'] });
    }
    if (args.testIds !== undefined) await assertTestsExist(ctx, args.testIds);
    const plan = await planFor(ctx, args.updateSetId);
    const switched = await applyUpdateSetPlan(client, plan);
    const suiteId = await insert(ctx, SUITE_TABLE, {
      name: args.name,
      ...(args.description === undefined ? {} : { description: args.description }),
      ...(args.parentId === undefined ? {} : { parent: args.parentId }),
    });
    const landing = await verifyLanding(client, SUITE_TABLE, suiteId, plan);
    const linked =
      args.testIds === undefined
        ? undefined
        : await linkTests(ctx, suiteId, args.testIds, undefined, plan);
    return {
      ...resultBase(ctx),
      sysId: suiteId,
      name: args.name,
      ...(linked === undefined ? {} : { testsLinked: linked.added }),
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
  },
});

export const atfSuiteAddTests = defineTool({
  name: 'atf_suite_add_tests',
  title: 'Add tests to an ATF suite',
  description:
    'Link up to 50 tests to a suite, after the tests already in it, in the order given. A test that is already linked is left as it is and reported in alreadyLinked. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    suiteId: nameOrIdArg('suite'),
    testIds: testIdsInput,
    abortOnFailure: z
      .boolean()
      .optional()
      .describe('Stop the suite run when one of these tests fails (default false).'),
  }),
  summary: (args) => ({
    action: 'Link tests to an ATF suite',
    target: `suite ${args.suiteId}`,
    changes: [`${args.testIds.length} tests`],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const suite = await resolveByName(ctx, SUITE_TABLE, 'suite', args.suiteId, 'suiteId');
    await assertTestsExist(ctx, args.testIds);
    const plan = await planFor(ctx, undefined);
    const linked = await linkTests(ctx, suite.sysId, args.testIds, args.abortOnFailure, plan);
    return {
      ...resultBase(ctx),
      suiteId: suite.sysId,
      added: linked.added,
      alreadyLinked: linked.alreadyLinked,
      ...linked.landing,
    };
  },
});

export const atfSuiteRemoveTest = defineTool({
  name: 'atf_suite_remove_test',
  title: 'Remove a test from an ATF suite',
  description:
    'Unlink one test from a suite (deletes the sys_atf_test_suite_test link; the test itself stays). Reports removed: false when the test was not in the suite. Uses the current update set, which must not be the Default one.',
  group: 'atf',
  tier: 'atf',
  requiredRoles: [...ATF_ROLES],
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    suiteId: nameOrIdArg('suite'),
    testId: sysIdArg('test'),
  }),
  summary: (args) => ({
    action: 'Unlink a test from an ATF suite',
    target: `test ${args.testId} in suite ${args.suiteId}`,
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const suite = await resolveByName(ctx, SUITE_TABLE, 'suite', args.suiteId, 'suiteId');
    const links = (await linksOf(ctx, suite.sysId)).filter((l) => text(l, 'test') === args.testId);
    if (links.length === 0) {
      return { ...resultBase(ctx), removed: false, suiteId: suite.sysId, testId: args.testId };
    }
    const plan = await planFor(ctx, undefined);
    for (const l of links) await remove(ctx, LINK_TABLE, text(l, 'sys_id'));
    const landing = await verifyLanding(client, LINK_TABLE, text(links[0], 'sys_id'), plan);
    return {
      ...resultBase(ctx),
      removed: true,
      suiteId: suite.sysId,
      testId: args.testId,
      linksDeleted: links.length,
      ...landing,
    };
  },
});
