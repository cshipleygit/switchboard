/**
 * The SPEC §8 / §11.6 tool catalogue as (name, group, static tier), for the SPEC §9 profile
 * counts. Tier `by_table` marks the generic writes; tools with a tier resolver use their
 * lowest tier (e.g. `group_member_add` W, `atf_test_create` atf). Spec data only.
 */
import type { ToolDescriptor, ToolGroup, ToolTier } from '../../src/permissions/profiles.js';

const R: ToolTier = 'read';
const W: ToolTier = 'write';
const C: ToolTier = 'cmdb_write';
const E: ToolTier = 'elevated';
const A: ToolTier = 'atf';
const T: ToolTier = 'by_table';

const RAW: Record<ToolGroup, readonly (readonly [string, ToolTier])[]> = {
  meta: [
    ['instance_list', R],
    ['instance_check', R],
    ['permissions_describe', R],
  ],
  generic_read: [
    ['table_query', R],
    ['table_get', R],
    ['table_aggregate', R],
    ['table_schema', R],
    ['table_find', R],
    ['choice_list', R],
    ['record_lookup', R],
    ['journal_list', R],
    ['attachment_list', R],
    ['attachment_download', R],
  ],
  generic_write: [
    ['table_create', T],
    ['table_update', T],
    ['table_delete', T],
    ['attachment_upload', T],
    ['attachment_delete', T],
  ],
  incident: [
    ['incident_search', R],
    ['incident_get', R],
    ['incident_create', W],
    ['incident_update', W],
    ['incident_add_note', W],
    ['incident_resolve', W],
  ],
  problem: [
    ['problem_search', R],
    ['problem_get', R],
    ['problem_create', W],
    ['problem_update', W],
    ['problem_link_incident', W],
  ],
  change: [
    ['change_search', R],
    ['change_get', R],
    ['change_create', W],
    ['change_update', W],
    ['change_next_states', R],
    ['change_templates_list', R],
    ['change_task_create', W],
    ['change_conflict_check', W],
    ['change_conflict_status', R],
  ],
  catalog: [
    ['catalog_search', R],
    ['catalog_item_get', R],
    ['catalog_order', W],
    ['request_search', R],
    ['request_item_get', R],
    ['approval_list', R],
    ['approval_decide', W],
  ],
  knowledge: [
    ['kb_search', R],
    ['kb_article_get', R],
    ['kb_list_bases', R],
    ['kb_article_create', W],
    ['kb_article_update', W],
  ],
  identity: [
    ['user_search', R],
    ['user_get', R],
    ['group_search', R],
    ['group_get', R],
    ['group_member_add', W],
    ['group_member_remove', W],
    ['role_grant', E],
    ['role_revoke', E],
  ],
  cmdb: [
    ['cmdb_class_list', R],
    ['cmdb_class_describe', R],
    ['cmdb_ci_search', R],
    ['cmdb_ci_get', R],
    ['cmdb_ci_relations', R],
    ['cmdb_ci_upsert', C],
    ['cmdb_ci_update', C],
    ['cmdb_relation_add', C],
    ['cmdb_relation_delete', C],
  ],
  updateset: [
    ['update_set_list', R],
    ['update_set_get', R],
    ['update_set_current_get', R],
    ['update_set_create', W],
    ['update_set_set_current', W],
    ['update_set_complete', W],
    ['update_set_retrieve', E],
    ['update_set_preview', E],
    ['update_set_commit', E],
    ['update_set_back_out', E],
    ['cicd_progress_get', R],
  ],
  dev: [
    ['dev_artifact_list', R],
    ['dev_artifact_get', R],
    ['dev_artifact_create', E],
    ['dev_artifact_update', E],
    ['script_search', R],
    ['property_get', R],
    ['property_set', E],
  ],
  flow: [
    ['flow_list', R],
    ['flow_get', R],
    ['flow_execution_list', R],
    ['flow_execution_get', R],
    ['flow_action_list', R],
  ],
  reporting: [
    ['report_list', R],
    ['report_get', R],
    ['report_run', R],
    ['pa_scorecard_get', R],
  ],
  atf: [
    ['atf_environment_check', R],
    ['atf_step_config_list', R],
    ['atf_step_config_get', R],
    ['atf_test_list', R],
    ['atf_test_get', R],
    ['atf_test_create', A],
    ['atf_test_update', A],
    ['atf_step_add', A],
    ['atf_step_update', A],
    ['atf_step_remove', A],
    ['atf_step_reorder', A],
    ['atf_suite_list', R],
    ['atf_suite_get', R],
    ['atf_suite_create', A],
    ['atf_suite_add_tests', A],
    ['atf_suite_remove_test', A],
    ['atf_suite_run', A],
    ['atf_test_run', A],
    ['atf_run_status', R],
    ['atf_run_results', R],
  ],
  catalog_admin: [
    ['catalog_item_build', E],
    ['catalog_variable_set_build', E],
    ['catalog_item_export', R],
  ],
};

export const SPEC_CATALOG: readonly ToolDescriptor[] = Object.entries(RAW).flatMap(
  ([group, tools]) => tools.map(([name, tier]) => ({ name, group: group as ToolGroup, tier })),
);
