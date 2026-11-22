/** `kb_article_create` and `kb_article_update` (SPEC §8.7): table `kb_knowledge`. */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { resolveReference } from '../../sn/references.js';
import { servicesFor } from '../../sn/services.js';
import { ValidationError } from '../../validation/errors.js';
import { assertWritableFields, validateFieldMap, type FieldMap } from '../../validation/fields.js';
import { resultBase } from '../generic/index.js';
import { changeLines, idInput, optionalOf, resolveRecordId } from '../itsm/common.js';
import { nothingToUpdate, writeTableRecord } from '../itsm/table-write.js';
import { KB_CATEGORY_REFERENCE, KB_REFERENCE } from './km.js';

const RESULT_FIELDS = [
  'sys_id',
  'number',
  'short_description',
  'workflow_state',
  'kb_knowledge_base',
  'kb_category',
];

const fieldsInput = z
  .record(z.string().max(80), z.union([z.string().max(10_000), z.number(), z.boolean()]))
  .describe(
    'Other article fields as field name to value, e.g. {"valid_to": "2027-01-01"}. Reference fields take a sys_id. System (sys_*) and password fields are refused.',
  );

async function checkedFields(
  ctx: ToolContext,
  fields: Readonly<Record<string, string | number | boolean>>,
): Promise<FieldMap> {
  const client = await ctx.instance.client();
  const map = validateFieldMap(fields, 'fields');
  assertWritableFields(map, 'fields', {
    passwordFields: await servicesFor(client).classifier.passwordFields('kb_knowledge'),
  });
  return map;
}

export const kbArticleCreate = defineTool({
  name: 'kb_article_create',
  title: 'Create a draft article',
  description:
    'Create a knowledge article as a draft (workflow state stays at its default; publishing is left to the KB workflow). kbId is a knowledge base title or sys_id; category a label or sys_id; text is HTML. Returns number and sys_id.',
  group: 'knowledge',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    kbId: z
      .string()
      .min(1)
      .max(200)
      .describe('Knowledge base title or sys_id (see kb_list_bases).'),
    shortDescription: z.string().min(1).max(160).describe('Article title.'),
    text: z.string().min(1).max(100_000).describe('Article body as HTML.'),
    category: z.string().min(1).max(200).optional().describe('Category label or sys_id.'),
    fields: optionalOf(fieldsInput),
  }),
  summary: (args) => ({
    action: 'Create a draft knowledge article',
    target: 'a new knowledge article',
    changes: changeLines([
      'kb_knowledge_base',
      'short_description',
      'text',
      ...(args['category'] === undefined ? [] : ['kb_category']),
      ...Object.keys((args['fields'] ?? {}) as Record<string, unknown>),
    ]),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const body: FieldMap =
      args.fields === undefined || Object.keys(args.fields).length === 0
        ? {}
        : await checkedFields(ctx, args.fields);
    if ('workflow_state' in body) {
      throw new ValidationError(
        'fields.workflow_state',
        'a new article stays a draft; leave workflow_state out',
      );
    }
    const kb = await resolveReference(client, KB_REFERENCE, args.kbId, 'kbId');
    body['kb_knowledge_base'] = kb.sysId;
    if (args.category !== undefined) {
      body['kb_category'] = (
        await resolveReference(client, KB_CATEGORY_REFERENCE, args.category, 'category')
      ).sysId;
    }
    body['short_description'] = args.shortDescription;
    body['text'] = args.text;
    const record = await writeTableRecord(ctx, 'kb_knowledge', undefined, body, RESULT_FIELDS);
    return { ...resultBase(ctx), table: 'kb_knowledge', created: true, record };
  },
});

export const kbArticleUpdate = defineTool({
  name: 'kb_article_update',
  title: 'Update a knowledge article',
  description:
    'Update fields of a knowledge article by number or sys_id. Only the fields you pass change, e.g. {"short_description": "…", "text": "<p>…</p>"}. Setting workflow_state is allowed; ServiceNow may refuse transitions its rules do not permit.',
  group: 'knowledge',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
    fields: fieldsInput,
  }),
  summary: (args) => ({
    action: 'Update a knowledge article',
    target: `knowledge article ${String(args['id'])}`,
    changes: changeLines(Object.keys((args['fields'] ?? {}) as Record<string, unknown>)),
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    if (Object.keys(args.fields).length === 0) throw nothingToUpdate();
    const body = await checkedFields(ctx, args.fields);
    const sysId = await resolveRecordId(ctx, 'kb_knowledge', args.id);
    const record = await writeTableRecord(ctx, 'kb_knowledge', sysId, body, RESULT_FIELDS);
    return { ...resultBase(ctx), table: 'kb_knowledge', updated: true, record };
  },
});
