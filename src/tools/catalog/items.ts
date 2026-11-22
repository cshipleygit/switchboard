/** `catalog_search`, `catalog_item_get` and `catalog_order` (SPEC §8.6, SN-SC). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { nextOffset, parseTotalCount } from '../../sn/paging.js';
import { apiUrl } from '../../sn/urls.js';
import { ValidationError } from '../../validation/errors.js';
import { sysId } from '../../validation/identifiers.js';
import {
  fieldsInput,
  fitList,
  limitInput,
  limitsOf,
  offsetInput,
  resolveLimit,
  resultBase,
} from '../generic/common.js';
import { resolveReference } from '../../sn/references.js';
import { optionalOf, USER_REFERENCE } from '../itsm/common.js';
import { asObject, pick, plain, sysIdArg } from './common.js';

const ITEM_FIELDS: Readonly<Record<string, string>> = {
  sys_id: 'sysId',
  name: 'name',
  short_description: 'shortDescription',
  type: 'type',
  price: 'price',
  category: 'category',
  catalogs: 'catalogs',
  order: 'order',
};

export const catalogSearch = defineTool({
  name: 'catalog_search',
  title: 'Search catalog items',
  description:
    'Find orderable service catalog items by text. Returns id, name, short description, price and category per item (no variables: use catalog_item_get for those). Optionally limit to one catalog or category by sys_id.',
  group: 'catalog',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .describe('Words to find in the item name or description.'),
    catalogId: optionalOf(sysIdArg('Only items in this catalog (sys_id).')),
    categoryId: optionalOf(sysIdArg('Only items in this category (sys_id).')),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const limit = resolveLimit(ctx, args.limit);
    const offset = args.offset ?? 0;
    const url = apiUrl(client.origin, 'sn_sc', ['servicecatalog', 'items'], {
      sysparm_text: args.text,
      sysparm_catalog:
        args.catalogId === undefined ? undefined : sysId(args.catalogId, 'catalogId'),
      sysparm_category:
        args.categoryId === undefined ? undefined : sysId(args.categoryId, 'categoryId'),
      sysparm_limit: limit,
      sysparm_offset: offset === 0 ? undefined : offset,
    });
    const res = await client.get<{ result?: unknown }>(url, { kind: 'plugin' });
    const rows = Array.isArray(res.body?.result) ? (res.body.result as unknown[]) : [];
    const { maxFieldChars } = limitsOf(ctx);
    const keep = args.fields === undefined ? undefined : new Set(args.fields);
    const records = rows.flatMap((row) => {
      const o = asObject(row);
      if (o === undefined) return [];
      const slim = pick(o, ITEM_FIELDS, maxFieldChars);
      if (keep === undefined) return [slim];
      return [Object.fromEntries(Object.entries(slim).filter(([k]) => keep.has(k)))];
    });
    const total = parseTotalCount(res.headers);
    const envelope = {
      ...resultBase(ctx),
      count: records.length,
      ...(total === undefined ? {} : { total }),
    };
    const fitted = fitList(
      ctx,
      records,
      envelope,
      offset,
      nextOffset(offset, records.length, limit, total),
    );
    return {
      ...envelope,
      count: fitted.records.length,
      ...(fitted.truncated ? { truncated: true } : {}),
      ...(fitted.nextOffset === undefined ? {} : { nextOffset: fitted.nextOffset }),
      records: fitted.records,
    };
  },
});

/** Variable types that only lay out the form. */
const LAYOUT_TYPES = /^(container_|break$|split$)/;

function shapeVariable(raw: unknown, maxChars: number): Record<string, unknown> | undefined {
  const v = asObject(raw);
  if (v === undefined) return undefined;
  const friendly = typeof v['friendly_type'] === 'string' ? v['friendly_type'] : '';
  if (LAYOUT_TYPES.test(friendly) || v['active'] === false) return undefined;
  const out = pick(
    v,
    {
      name: 'name',
      label: 'label',
      friendly_type: 'type',
      mandatory: 'mandatory',
      read_only: 'readOnly',
      help_text: 'helpText',
      max_length: 'maxLength',
      order: 'order',
      value: 'default',
    },
    maxChars,
  );
  const choices = Array.isArray(v['choices']) ? (v['choices'] as unknown[]) : [];
  const shaped = choices.flatMap((c) => {
    const o = asObject(c);
    return o === undefined ? [] : [pick(o, { label: 'label', value: 'value' }, maxChars)];
  });
  if (shaped.length > 0) out['choices'] = shaped;
  return out;
}

export const catalogItemGet = defineTool({
  name: 'catalog_item_get',
  title: 'Get a catalog item',
  description:
    'Get one catalog item by sys_id with its variables: name, label, type, mandatory, choices and defaults. Use the variable names as the keys of catalog_order variables. Layout-only and inactive variables are left out.',
  group: 'catalog',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    itemId: sysIdArg('The catalog item sys_id (from catalog_search).'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const url = apiUrl(client.origin, 'sn_sc', [
      'servicecatalog',
      'items',
      sysId(args.itemId, 'itemId'),
    ]);
    const res = await client.get<{ result?: unknown }>(url, { kind: 'record' });
    const item = asObject(res.body?.result);
    if (item === undefined) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
        httpStatus: res.status,
      });
    }
    const { maxFieldChars } = limitsOf(ctx);
    const rows = Array.isArray(item['variables']) ? (item['variables'] as unknown[]) : [];
    const variables = rows.flatMap((r) => {
      const v = shapeVariable(r, maxFieldChars);
      return v === undefined ? [] : [v];
    });
    return {
      ...resultBase(ctx),
      item: {
        ...pick(
          item,
          {
            ...ITEM_FIELDS,
            description: 'description',
            availability: 'availability',
            request_method: 'requestMethod',
            mandatory_attachment: 'mandatoryAttachment',
            show_quantity: 'showQuantity',
            visible_standalone: 'visibleStandalone',
          },
          maxFieldChars,
        ),
        variableCount: variables.length,
        variables,
      },
    };
  },
});

const VARIABLE_NAME = /^[A-Za-z][A-Za-z0-9_]{0,79}$/;
const MAX_VARIABLES = 100;

type VariableValue = string | number | boolean;

function checkVariables(variables: Readonly<Record<string, VariableValue>>): void {
  const names = Object.keys(variables);
  if (names.length > MAX_VARIABLES) {
    throw new ValidationError('variables', `may set at most ${MAX_VARIABLES} variables`);
  }
  for (const name of names) {
    if (!VARIABLE_NAME.test(name)) {
      throw new ValidationError(
        `variables.${name}`,
        'must be a variable name (see catalog_item_get)',
      );
    }
  }
}

export const catalogOrder = defineTool({
  name: 'catalog_order',
  title: 'Order a catalog item',
  description:
    'Order a catalog item now (creates a request and its requested item; hard to undo). variables maps variable names from catalog_item_get to values; mandatory ones are enforced by ServiceNow. requestedFor is a user name, email, full name or sys_id.',
  group: 'catalog',
  tier: 'write',
  inputSchema: z.object({
    instance: instanceInput,
    itemId: sysIdArg('The catalog item sys_id.'),
    variables: z
      .record(z.string().max(80), z.union([z.string().max(10_000), z.number(), z.boolean()]))
      .describe('Variable name to value. Pass {} for an item without variables.'),
    quantity: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('How many to order (default 1).'),
    requestedFor: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        'Order on behalf of this user (name, email, user name or sys_id). Default: the caller.',
      ),
  }),
  summary: (args) => ({
    action: 'Order a catalog item',
    target: `catalog item ${String(args['itemId'])}`,
    changes: [
      `quantity ${String(args['quantity'] ?? 1)}`,
      ...Object.keys((args['variables'] ?? {}) as Record<string, unknown>).map(
        (n) => `variable ${n}`,
      ),
      ...(args['requestedFor'] === undefined ? [] : ['requested for another user']),
    ],
    irreversible: true,
  }),
  handler: async (args, ctx) => {
    checkVariables(args.variables);
    const client = await ctx.instance.client();
    const requestedFor =
      args.requestedFor === undefined
        ? undefined
        : (await resolveReference(client, USER_REFERENCE, args.requestedFor, 'requestedFor')).sysId;
    const url = apiUrl(client.origin, 'sn_sc', [
      'servicecatalog',
      'items',
      args.itemId,
      'order_now',
    ]);
    const res = await client.request<{ result?: unknown }>('POST', url, {
      kind: 'record',
      body: {
        json: {
          sysparm_quantity: String(args.quantity ?? 1),
          variables: args.variables,
          ...(requestedFor === undefined ? {} : { sysparm_requested_for: requestedFor }),
        },
      },
    });
    const result = asObject(res.body?.result);
    if (result === undefined) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned an unexpected response shape', {
        httpStatus: res.status,
      });
    }
    const { maxFieldChars } = limitsOf(ctx);
    const request: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(result)) {
      const p = plain(v, maxFieldChars);
      if (p !== undefined) request[k] = p;
    }
    return { ...resultBase(ctx), ordered: true, itemId: args.itemId, request };
  },
});
