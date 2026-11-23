import { describe, expect, it } from 'vitest';
import * as z from 'zod/v4';
import { CONFIRMATION_DESCRIPTION_NOTE } from '../../../src/permissions/confirm.js';
import { SnError } from '../../../src/sn/errors.js';
import {
  MAX_DESCRIPTION_CHARS,
  defineTool,
  instanceInput,
  isGateStop,
  validationErrorFrom,
  type ToolSpec,
} from '../../../src/server/define-tool.js';
import { ALL_TOOLS } from '../../../src/tools/index.js';
import { SPEC_CATALOG } from '../../fixtures/spec-catalog.js';

const schema = z.object({ instance: instanceInput, id: z.string().describe('Record id.') });

function spec(overrides: Partial<ToolSpec<typeof schema>> = {}): ToolSpec<typeof schema> {
  return {
    name: 'thing_get',
    title: 'Get thing',
    description: 'Reads a thing.',
    group: 'generic_read',
    tier: 'read',
    inputSchema: schema,
    handler: (args) => Promise.resolve({ id: args.id }),
    ...overrides,
  };
}

const summary = () => ({ action: 'Change thing', target: 'thing 1', irreversible: false });

describe('defineTool: annotations (SPEC §8)', () => {
  it('read tools are read-only and idempotent', () => {
    expect(defineTool(spec()).annotations).toEqual({
      title: 'Get thing',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
  });

  it('writes are not read-only and not destructive unless they delete or always confirm', () => {
    const write = defineTool(spec({ name: 'thing_update', tier: 'write', summary }));
    expect(write.annotations).toMatchObject({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
    });
    expect(write.description).toBe('Reads a thing.');
    const del = defineTool(
      spec({ name: 'thing_delete', tier: 'write', destructive: true, summary }),
    );
    expect(del.annotations.destructiveHint).toBe(true);
    expect(del.description).toBe(`Reads a thing. ${CONFIRMATION_DESCRIPTION_NOTE}`);
    const always = defineTool(
      spec({ name: 'thing_commit', tier: 'elevated', alwaysConfirm: true, summary }),
    );
    expect(always.annotations.destructiveHint).toBe(true);
    expect(always.alwaysConfirm).toBe(true);
  });
});

describe('defineTool: inputs', () => {
  it('adds confirmToken to tools that can need confirmation, not to read tools', () => {
    expect(Object.keys(defineTool(spec()).inputSchema.shape)).toEqual(['instance', 'id']);
    const write = defineTool(spec({ name: 'thing_update', tier: 'write', summary }));
    expect(Object.keys(write.inputSchema.shape)).toEqual(['instance', 'id', 'confirmToken']);
    const byTable = defineTool(
      spec({ name: 'table_update', tier: 'by_table', group: 'generic_write' }),
    );
    expect(Object.keys(byTable.inputSchema.shape)).toContain('confirmToken');
  });

  it('re-parses arguments and names the bad argument', () => {
    const def = defineTool(spec());
    expect(def.parse({ id: 'x', extra: 1 })).toEqual({ id: 'x' });
    expect(() => def.parse(undefined)).toThrow(/id/);
    try {
      def.parse({ id: 7 });
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(SnError);
      expect((err as SnError).code).toBe('VALIDATION_ERROR');
      expect((err as SnError).toPayload()).toMatchObject({ argument: 'id' });
    }
  });

  it('names the arguments object when an issue has no path', () => {
    const e = validationErrorFrom(
      new z.ZodError([{ code: 'custom', path: [], message: 'bad', input: 1 }]),
    );
    expect(e.message).toBe('arguments: bad');
    expect(validationErrorFrom(new z.ZodError([])).message).toBe('arguments: invalid arguments');
  });

  it('passes the summary and handler through with typed arguments', async () => {
    const def = defineTool(
      spec({
        name: 'thing_update',
        tier: 'write',
        summary: (a) => ({ action: 'Update', target: a.id, irreversible: false }),
      }),
    );
    expect(def.summary?.({ id: 'T1' }, {} as never).target).toBe('T1');
    expect(await def.handler({ id: 'T1' }, {} as never)).toEqual({ id: 'T1' });
    expect(defineTool(spec()).summary).toBeUndefined();
  });
});

describe('defineTool: checks', () => {
  it.each([
    [{ name: 'Bad-Name' }, /name must match/],
    [{ description: 'x'.repeat(MAX_DESCRIPTION_CHARS + 1) }, /description is 401 chars/],
    [{ alwaysConfirm: true }, /read tool cannot/],
    [{ destructive: true }, /read tool cannot/],
    [{ requiredRoles: [] }, /must not be empty/],
    [{ requiredRoles: ['itil'], group: 'meta' }, /never declare requiredRoles/],
    [
      { requiredRoles: ['itil'], tier: 'by_table', group: 'generic_write' },
      /never declare requiredRoles/,
    ],
    [{ tier: 'write' }, /needs a confirmation summary/],
    [
      { inputSchema: z.object({ instance: instanceInput, id: z.string() }) },
      /input "id" has no .describe/,
    ],
    [{ inputSchema: z.object({ id: z.string().describe('Id.') }) }, /shared instance input/],
  ] as const)('rejects %o', (overrides, message) => {
    expect(() => defineTool(spec(overrides as Partial<ToolSpec<typeof schema>>))).toThrow(message);
  });

  it('counts the appended confirmation note against the limit', () => {
    const room = MAX_DESCRIPTION_CHARS - CONFIRMATION_DESCRIPTION_NOTE.length - 1;
    expect(() =>
      defineTool(
        spec({
          name: 'a_delete',
          tier: 'write',
          destructive: true,
          summary,
          description: 'x'.repeat(room),
        }),
      ),
    ).not.toThrow();
    expect(() =>
      defineTool(
        spec({
          name: 'a_delete',
          tier: 'write',
          destructive: true,
          summary,
          description: 'x'.repeat(room + 1),
        }),
      ),
    ).toThrow(/description/);
  });

  it('keeps requiredRoles on domain tools', () => {
    expect(defineTool(spec({ group: 'incident', requiredRoles: ['itil'] })).requiredRoles).toEqual([
      'itil',
    ]);
  });
});

describe('isGateStop', () => {
  it('recognises gate stops only', () => {
    expect(isGateStop({ kind: 'gate_stop', outcome: {} })).toBe(true);
    expect(isGateStop({ kind: 'other' })).toBe(false);
    expect(isGateStop(null)).toBe(false);
    expect(isGateStop('gate_stop')).toBe(false);
  });
});

describe('the real registry', () => {
  it('matches the SPEC catalogue for every implemented tool (name, group, tier)', () => {
    const catalog = new Map(SPEC_CATALOG.map((t) => [t.name, t]));
    for (const tool of ALL_TOOLS) {
      const entry = catalog.get(tool.name);
      expect(entry, tool.name).toBeDefined();
      expect({ group: tool.group, tier: tool.tier }).toEqual({
        group: entry?.group,
        tier: entry?.tier,
      });
    }
    expect(ALL_TOOLS.map((t) => t.name).sort()).toEqual([
      'approval_decide',
      'approval_list',
      'atf_environment_check',
      'atf_step_add',
      'atf_step_config_get',
      'atf_step_config_list',
      'atf_step_remove',
      'atf_step_reorder',
      'atf_step_update',
      'atf_suite_add_tests',
      'atf_suite_create',
      'atf_suite_get',
      'atf_suite_list',
      'atf_suite_remove_test',
      'atf_test_create',
      'atf_test_get',
      'atf_test_list',
      'atf_test_update',
      'attachment_delete',
      'attachment_download',
      'attachment_list',
      'attachment_upload',
      'catalog_item_build',
      'catalog_item_export',
      'catalog_item_get',
      'catalog_order',
      'catalog_search',
      'catalog_variable_set_build',
      'change_conflict_check',
      'change_conflict_status',
      'change_create',
      'change_get',
      'change_next_states',
      'change_search',
      'change_task_create',
      'change_templates_list',
      'change_update',
      'choice_list',
      'cicd_progress_get',
      'cmdb_ci_get',
      'cmdb_ci_relations',
      'cmdb_ci_search',
      'cmdb_ci_update',
      'cmdb_ci_upsert',
      'cmdb_class_describe',
      'cmdb_class_list',
      'cmdb_relation_add',
      'cmdb_relation_delete',
      'dev_artifact_create',
      'dev_artifact_get',
      'dev_artifact_list',
      'dev_artifact_update',
      'flow_action_list',
      'flow_execution_get',
      'flow_execution_list',
      'flow_get',
      'flow_list',
      'group_get',
      'group_member_add',
      'group_member_remove',
      'group_search',
      'incident_add_note',
      'incident_create',
      'incident_get',
      'incident_resolve',
      'incident_search',
      'incident_update',
      'instance_check',
      'instance_list',
      'journal_list',
      'kb_article_create',
      'kb_article_get',
      'kb_article_update',
      'kb_list_bases',
      'kb_search',
      'pa_scorecard_get',
      'permissions_describe',
      'problem_create',
      'problem_get',
      'problem_link_incident',
      'problem_search',
      'problem_update',
      'property_get',
      'property_set',
      'record_lookup',
      'report_get',
      'report_list',
      'report_run',
      'request_item_get',
      'request_search',
      'role_grant',
      'role_revoke',
      'script_search',
      'table_aggregate',
      'table_create',
      'table_delete',
      'table_find',
      'table_get',
      'table_query',
      'table_schema',
      'table_update',
      'update_set_back_out',
      'update_set_commit',
      'update_set_complete',
      'update_set_create',
      'update_set_current_get',
      'update_set_get',
      'update_set_list',
      'update_set_preview',
      'update_set_retrieve',
      'update_set_set_current',
      'user_get',
      'user_search',
    ]);
  });

  it('keeps every description within the SPEC §17 limit', () => {
    for (const tool of ALL_TOOLS)
      expect(tool.description.length).toBeLessThanOrEqual(MAX_DESCRIPTION_CHARS);
  });
});
