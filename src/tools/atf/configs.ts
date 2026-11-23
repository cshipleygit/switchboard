/** `atf_step_config_list` and `atf_step_config_get` (SPEC §11.6). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { inputChoices, loadStepConfig, runsScript } from '../../sn/atf-inputs.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import {
  displayValueInput,
  fieldsInput,
  limitInput,
  offsetInput,
  resultBase,
} from '../generic/common.js';
import { getRecord, queryRecords } from '../generic/index.js';
import { ATF_CONFIG_ROLES, nameOrIdArg, text } from './common.js';

const ENVIRONMENTS = ['UI', 'Server - Independent', 'Server - REST'] as const;

/** Strips tags and collapses white space (the config's HTML description). */
function plain(html: string, max = 1000): string {
  const t = html
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

export const atfStepConfigList = defineTool({
  name: 'atf_step_config_list',
  title: 'List ATF step types',
  description:
    'Find ATF step types (step configs) such as Impersonate, Record Insert or Run Server Side Script. text matches the name; environment is UI, Server - Independent or Server - REST (UI steps need a client test runner). Deprecated and inactive types are left out unless includeDeprecated. Then use atf_step_config_get for the inputs.',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_CONFIG_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words in the step type name.'),
    category: z
      .string()
      .max(100)
      .optional()
      .describe('Exact category name, e.g. Server, Form, Service Catalog.'),
    environment: z.enum(ENVIRONMENTS).optional().describe('Only step types of this environment.'),
    includeDeprecated: z
      .boolean()
      .optional()
      .describe('Also list deprecated and inactive step types (default false).'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    // `name` is a translated field: LIKE on it misses most configs on the PDI, so the plain
    // `sys_name` copy is searched too.
    const words = args.text?.trim() ?? '';
    const query = joinAnd(
      words === ''
        ? ''
        : `${condition('name', 'LIKE', words, 'text')}^OR${condition('sys_name', 'LIKE', words, 'text')}`,
      args.category === undefined ? '' : condition('category.name', '=', args.category, 'category'),
      args.environment === undefined
        ? ''
        : condition('step_env.name', '=', args.environment, 'environment'),
      args.includeDeprecated === true ? '' : 'active=true^deprecated=false^ORdeprecatedISEMPTY',
    );
    return queryRecords(ctx, {
      table: 'sys_atf_step_config',
      query,
      orderBy: { field: 'name' },
      fields: args.fields ?? ['sys_id', 'name', 'category', 'step_env', 'active', 'deprecated'],
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});

export const atfStepConfigGet = defineTool({
  name: 'atf_step_config_get',
  title: 'Get an ATF step type',
  description:
    'Get one ATF step type (by sys_id or exact name) with its inputs: name, label, type, mandatory, default, referenced table, the input it depends on and, for choice inputs, the allowed values. Use the input names as keys of inputs in atf_step_add and atf_test_create.',
  group: 'atf',
  tier: 'read',
  requiredRoles: [...ATF_CONFIG_ROLES],
  inputSchema: z.object({
    instance: instanceInput,
    id: nameOrIdArg('step config'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const config = await loadStepConfig(client, args.id, 'id');
    const record = await getRecord(ctx, {
      table: 'sys_atf_step_config',
      sysId: config.sysId,
      fields: ['html_description'],
      displayValue: 'raw',
    });
    const inputs = [];
    for (const i of config.inputs) {
      const choices =
        i.type === 'choice' ? await inputChoices(client, config.sysId, i.element) : undefined;
      inputs.push({
        name: i.element,
        label: i.label,
        type: i.type,
        mandatory: i.mandatory,
        ...(i.defaultValue === '' ? {} : { default: i.defaultValue }),
        ...(i.reference === '' ? {} : { reference: i.reference }),
        ...(i.dependsOn === '' ? {} : { dependsOn: i.dependsOn }),
        ...(choices === undefined || choices.length === 0 ? {} : { choices }),
      });
    }
    return {
      ...resultBase(ctx),
      sysId: config.sysId,
      name: config.name,
      environment: config.environment,
      category: config.category,
      active: config.active,
      deprecated: config.deprecated,
      description: plain(text(record, 'html_description')),
      runsScript: runsScript(config),
      inputs,
    };
  },
});
