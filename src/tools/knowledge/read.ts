/** `kb_search`, `kb_article_get` and `kb_list_bases` (SPEC §8.7). */
import * as z from 'zod/v4';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { nextOffset } from '../../sn/paging.js';
import { resolveReference } from '../../sn/references.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { apiUrl } from '../../sn/urls.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import {
  displayValueInput,
  fieldsInput,
  fitList,
  limitInput,
  limitsOf,
  offsetInput,
  resolveLimit,
  resultBase,
  shapeOptions,
} from '../generic/common.js';
import { getRecord, queryRecords } from '../generic/index.js';
import { idInput, resolveRecordId } from '../itsm/common.js';
import { asObject } from '../catalog/common.js';
import { KB_REFERENCE, tryKm } from './km.js';

const SEARCH_FIELDS = [
  'sys_id',
  'number',
  'short_description',
  'kb_knowledge_base',
  'kb_category',
  'language',
  'published',
  'valid_to',
  'sys_view_count',
];

const ARTICLE_FIELDS = [
  'sys_id',
  'number',
  'short_description',
  'text',
  'kb_knowledge_base',
  'kb_category',
  'workflow_state',
  'language',
  'author',
  'article_type',
  'published',
  'valid_to',
  'sys_updated_on',
  'sys_view_count',
];

const LANGUAGE = /^[a-z]{2}([-_][A-Za-z]{2,4})?$/;

async function kbId(ctx: ToolContext, input: string | undefined): Promise<string | undefined> {
  if (input === undefined) return undefined;
  const client = await ctx.instance.client();
  return (await resolveReference(client, KB_REFERENCE, input, 'kbId')).sysId;
}

export const kbSearch = defineTool({
  name: 'kb_search',
  title: 'Search knowledge articles',
  description:
    'Search knowledge articles by text. Uses the Knowledge REST API; when the instance lacks it, falls back to published articles in the kb_knowledge table and says so (fallback field). kbId is a knowledge base title or sys_id; language is e.g. "en".',
  group: 'knowledge',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().trim().min(1).max(200).describe('Words to find in the article title or body.'),
    kbId: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe('Only this knowledge base (title or sys_id).'),
    language: z.string().max(10).optional().describe('Article language code, e.g. "en".'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    if (args.language !== undefined && !LANGUAGE.test(args.language)) {
      throw new ValidationError('language', 'must be a language code such as en');
    }
    const client = await ctx.instance.client();
    const kb = await kbId(ctx, args.kbId);
    const limit = resolveLimit(ctx, args.limit);
    const offset = args.offset ?? 0;

    const km = await tryKm(client, async () => {
      const url = apiUrl(client.origin, 'sn_km_api', ['knowledge', 'articles'], {
        query: args.text,
        kb,
        language: args.language,
        limit,
        offset: offset === 0 ? undefined : offset,
        fields: args.fields === undefined ? undefined : args.fields.join(','),
      });
      return client.get<{ result?: unknown }>(url, { kind: 'plugin' });
    });

    if ('value' in km) {
      const result = asObject(km.value.body?.result);
      const articles = Array.isArray(result?.['articles']) ? (result['articles'] as unknown[]) : [];
      const options = shapeOptions(ctx, new Set());
      const records = articles.flatMap((a) => {
        const o = asObject(a);
        return o === undefined ? [] : [shapeRecord(o as SnRecord, options)];
      });
      const envelope = { ...resultBase(ctx), source: 'km_api', count: records.length };
      const fitted = fitList(
        ctx,
        records,
        envelope,
        offset,
        nextOffset(offset, records.length, limit, undefined),
      );
      return {
        ...envelope,
        count: fitted.records.length,
        ...(fitted.truncated ? { truncated: true } : {}),
        ...(fitted.nextOffset === undefined ? {} : { nextOffset: fitted.nextOffset }),
        records: fitted.records,
      };
    }

    // Fallback: the OR group comes first so its ^OR never touches the other filters.
    const text = args.text.trim();
    const query = joinAnd(
      [
        condition('short_description', 'LIKE', text, 'text'),
        `OR${condition('text', 'LIKE', text, 'text')}`,
      ].join('^'),
      'workflow_state=published',
      kb === undefined ? '' : `kb_knowledge_base=${kb}`,
      args.language === undefined ? '' : `language=${args.language}`,
    );
    const rows = await queryRecords(ctx, {
      table: 'kb_knowledge',
      query,
      orderBy: { field: 'sys_updated_on', desc: true },
      fields: args.fields ?? SEARCH_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
    return { ...rows, source: 'table', fallback: km.fallback };
  },
});

/** Cuts the article text so the whole result fits `limits.maxResultBytes`. */
function fitArticle(ctx: ToolContext, base: Record<string, unknown>, article: SnRecord): SnRecord {
  const text = article['text'];
  if (typeof text !== 'string') return article;
  const bytes = (v: unknown): number => Buffer.byteLength(JSON.stringify(v), 'utf8');
  const budget =
    limitsOf(ctx).maxResultBytes - 1024 - bytes({ ...base, article: { ...article, text: '' } });
  if (bytes(text) <= budget) return article;
  let keep = Math.max(0, Math.min(text.length, budget));
  const marker = (n: number): string => `${text.slice(0, n)}…[truncated ${text.length - n} chars]`;
  while (keep > 0 && bytes(marker(keep)) > budget) keep = Math.floor(keep * 0.9);
  return { ...article, text: marker(keep), textTruncated: true };
}

export const kbArticleGet = defineTool({
  name: 'kb_article_get',
  title: 'Get a knowledge article',
  description:
    'Get one knowledge article by number (KB0010001) or sys_id: HTML text plus metadata. Uses the Knowledge REST API, falling back to the kb_knowledge table (fallback field). Long text is cut to fit the result limit (textTruncated).',
  group: 'knowledge',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const sysId = await resolveRecordId(ctx, 'kb_knowledge', args.id);
    const base = { ...resultBase(ctx), table: 'kb_knowledge', sysId };

    const km = await tryKm(client, () =>
      client.get<{ result?: unknown }>(
        apiUrl(client.origin, 'sn_km_api', ['knowledge', 'articles', sysId]),
        { kind: 'record' },
      ),
    );
    if ('value' in km) {
      const result = asObject(km.value.body?.result);
      const article = shapeRecord(
        (result ?? {}) as SnRecord,
        shapeOptions(ctx, new Set(), ['text']),
      );
      return {
        ...base,
        source: 'km_api',
        article: fitArticle(ctx, { ...base, source: 'km_api' }, article),
      };
    }

    const article = await getRecord(ctx, {
      table: 'kb_knowledge',
      sysId,
      fields: ARTICLE_FIELDS,
      fullFields: ['text'],
    });
    const head = { ...base, source: 'table', fallback: km.fallback };
    return { ...head, article: fitArticle(ctx, head, article) };
  },
});

export const kbListBases = defineTool({
  name: 'kb_list_bases',
  title: 'List knowledge bases',
  description:
    'List knowledge bases (sys_id, title, description, owner, active), by title. text filters on title or description. Use the sys_id or title as kbId in kb_search and kb_article_create.',
  group: 'knowledge',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().max(200).optional().describe('Words to find in the title or description.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const text = args.text?.trim() ?? '';
    const query =
      text === ''
        ? ''
        : [
            condition('title', 'LIKE', text, 'text'),
            `OR${condition('description', 'LIKE', text, 'text')}`,
          ].join('^');
    return queryRecords(ctx, {
      table: 'kb_knowledge_base',
      query,
      orderBy: { field: 'title' },
      fields: args.fields ?? ['sys_id', 'title', 'description', 'owner', 'active'],
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});
