/**
 * The developer artifact types of SPEC §8.11: table, name field and script/body fields. Field
 * names were confirmed on the PDI (read-only `sys_dictionary`, 2026-11-22; PLAN.md Platform facts).
 */

export const ARTIFACT_TYPE_NAMES = [
  'script_include',
  'business_rule',
  'client_script',
  'ui_action',
  'ui_policy',
  'ui_script',
  'ui_page',
  'scheduled_job',
  'fix_script',
  'acl',
  'scripted_rest_api',
  'scripted_rest_resource',
  'widget',
] as const;
export type ArtifactType = (typeof ARTIFACT_TYPE_NAMES)[number];

export interface ArtifactDef {
  readonly type: ArtifactType;
  readonly table: string;
  /** The field that names the record (`short_description` for UI policies). */
  readonly nameField: string;
  /** Script or body fields: left out of lists, returned whole by `dev_artifact_get`. */
  readonly scriptFields: readonly string[];
  /** Whether the table has an `active` field. */
  readonly hasActive: boolean;
  /** Other short fields shown in lists. */
  readonly listFields: readonly string[];
}

const def = (
  type: ArtifactType,
  table: string,
  scriptFields: readonly string[],
  extra: Partial<Pick<ArtifactDef, 'nameField' | 'hasActive' | 'listFields'>> = {},
): [ArtifactType, ArtifactDef] => [
  type,
  { type, table, scriptFields, nameField: 'name', hasActive: true, listFields: [], ...extra },
];

export const ARTIFACTS: Readonly<Record<ArtifactType, ArtifactDef>> = Object.fromEntries([
  def('script_include', 'sys_script_include', ['script'], {
    listFields: ['api_name', 'client_callable', 'access'],
  }),
  def('business_rule', 'sys_script', ['script'], { listFields: ['collection', 'when', 'order'] }),
  def('client_script', 'sys_script_client', ['script'], {
    listFields: ['table', 'type', 'ui_type'],
  }),
  def('ui_action', 'sys_ui_action', ['script', 'client_script_v2'], { listFields: ['table'] }),
  def('ui_policy', 'sys_ui_policy', ['script_true', 'script_false'], {
    nameField: 'short_description',
    listFields: ['table', 'order'],
  }),
  def('ui_script', 'sys_ui_script', ['script'], { listFields: ['global'] }),
  def('ui_page', 'sys_ui_page', ['html', 'client_script', 'processing_script'], {
    hasActive: false,
    listFields: ['category', 'direct'],
  }),
  def('scheduled_job', 'sysauto_script', ['script'], { listFields: ['run_type'] }),
  def('fix_script', 'sys_script_fix', ['script'], { hasActive: false }),
  def('acl', 'sys_security_acl', ['script'], { listFields: ['operation', 'type', 'advanced'] }),
  def('scripted_rest_api', 'sys_ws_definition', [], {
    listFields: ['service_id', 'base_uri', 'namespace'],
  }),
  def('scripted_rest_resource', 'sys_ws_operation', ['operation_script'], {
    listFields: ['http_method', 'relative_path', 'web_service_definition'],
  }),
  def('widget', 'sp_widget', ['script', 'client_script', 'template', 'css'], {
    hasActive: false,
    listFields: ['id', 'category'],
  }),
]) as Record<ArtifactType, ArtifactDef>;

/** Types whose bodies `script_search` can look into. */
export const SCRIPT_TYPE_NAMES: readonly ArtifactType[] = ARTIFACT_TYPE_NAMES.filter(
  (t) => ARTIFACTS[t].scriptFields.length > 0,
);
