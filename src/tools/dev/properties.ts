/**
 * `property_get` and `property_set` (SPEC §8.11). Properties live in `sys_properties` (fields
 * `name`, `value`, `type`, `description`, `suffix`, `is_private`, `choices`; confirmed on the PDI).
 * Values of `password` / `password2` type are never returned and never written. `property_set`
 * is tier `elevated`, confirms on every environment, and follows the update-set discipline of
 * SPEC §8.13 (a property is a `sys_metadata` record).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { shapeRecord, type SnRecord } from '../../sn/shape.js';
import { applyUpdateSetPlan, verifyLanding } from '../../sn/update-set-guard.js';
import { tableRecordUrl, tableUrl } from '../../sn/urls.js';
import { condition, freeTextQueryValue } from '../../validation/encoded-query.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID } from '../../validation/identifiers.js';
import { resolveLimit, resultBase, shapeOptions } from '../generic/common.js';
import { planFor } from './artifacts.js';

const TABLE = 'sys_properties';
const PROPERTY_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,159}$/;
const PROPERTY_TYPE = /^[a-z][a-z0-9_]{0,39}$/;
const PASSWORD_TYPE = /^password/;
const READ_FIELDS = [
  'sys_id',
  'name',
  'value',
  'type',
  'description',
  'suffix',
  'is_private',
  'choices',
  'sys_scope',
  'sys_updated_on',
];
const REDACTED = '[redacted]';

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

function propertyName(value: string, argument: string): string {
  if (!PROPERTY_NAME.test(value)) {
    throw new ValidationError(
      argument,
      'must be a property name: letters, digits, _ . - (e.g. glide.ui.example)',
    );
  }
  return value;
}

export const propertyGet = defineTool({
  name: 'property_get',
  title: 'Read system properties',
  description:
    'Read system properties (sys_properties) by exact names (1-50) or by name prefix: value, type, description, scope. Values of password-type properties are always redacted. Properties that do not exist are listed in notFound.',
  group: 'dev',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    names: z
      .array(z.string().max(160))
      .min(1)
      .max(50)
      .optional()
      .describe('Exact property names, e.g. ["glide.ui.session_timeout"]. Give this or prefix.'),
    prefix: z
      .string()
      .min(1)
      .max(160)
      .optional()
      .describe('Name prefix, e.g. "glide.ui.". Give this or names.'),
  }),
  handler: async (args, ctx) => {
    if ((args.names === undefined) === (args.prefix === undefined)) {
      throw new ValidationError('names', 'give either names or prefix, not both and not neither');
    }
    const client = await ctx.instance.client();
    const limit = resolveLimit(ctx, undefined);
    let query: string;
    const names = args.names?.map((n) => propertyName(n, 'names'));
    if (names !== undefined) {
      query = condition('name', 'IN', names.join(','), 'names');
    } else {
      query = condition('name', 'STARTSWITH', propertyName(args.prefix ?? '', 'prefix'), 'prefix');
    }
    const list = await listRecords(client, TABLE, {
      query: `${query}^ORDERBYname`,
      fields: READ_FIELDS,
      limit: names === undefined ? limit : Math.max(limit, names.length),
    });
    const options = shapeOptions(ctx, new Set());
    const records = list.records.map((r) => {
      const secret = PASSWORD_TYPE.test(text(r['type']));
      return shapeRecord(secret ? { ...r, value: REDACTED } : r, options);
    });
    const found = new Set(list.records.map((r) => text(r['name'])));
    const notFound = names?.filter((n) => !found.has(n)) ?? [];
    return {
      ...resultBase(ctx),
      count: records.length,
      ...(list.nextOffset === undefined ? {} : { truncated: true }),
      ...(notFound.length === 0 ? {} : { notFound }),
      records,
    };
  },
});

export const propertySet = defineTool({
  name: 'property_set',
  title: 'Set a system property',
  description:
    'Set the value of an existing system property, or create it (optional type, default string; password types refused). Changes instance behaviour and can run in production: always asks the user to confirm. Needs a non-default current update set (DEFAULT_UPDATE_SET).',
  group: 'dev',
  tier: 'elevated',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    name: z.string().min(1).max(160).describe('Property name, e.g. x_acme.feature_enabled.'),
    value: z.string().max(4000).describe('The new value, as text (booleans: true or false).'),
    type: z
      .string()
      .max(40)
      .optional()
      .describe('Property type when creating it (string, integer, boolean, ...). Default string.'),
    description: z.string().max(1000).optional().describe('What the property is for.'),
    updateSetId: z
      .string()
      .regex(SYS_ID, 'must be a sys_id (32 lowercase hex characters)')
      .optional()
      .describe('An in-progress update set to make current first (also needs the write tier).'),
  }),
  summary: (args) => ({
    action: 'Set a system property',
    target: String(args['name']),
    changes: [
      `value → ${JSON.stringify(String(args['value']).slice(0, 80))}`,
      ...(args['type'] === undefined ? [] : [`type → ${String(args['type'])}`]),
    ],
    irreversible: false,
  }),
  handler: async (args, ctx) => {
    const name = propertyName(args.name, 'name');
    freeTextQueryValue(args.value, 'value');
    if (args.type !== undefined) {
      if (!PROPERTY_TYPE.test(args.type)) {
        throw new ValidationError('type', 'must be a property type such as string or boolean');
      }
      if (PASSWORD_TYPE.test(args.type)) {
        throw new ValidationError(
          'type',
          'password properties are never written',
          'FIELD_FORBIDDEN',
        );
      }
    }
    const client = await ctx.instance.client();
    const { records } = await listRecords(client, TABLE, {
      query: condition('name', '=', name, 'name'),
      fields: ['sys_id', 'type'],
      limit: 2,
    });
    if (records.length > 1) {
      throw new SnError(
        'REFERENCE_AMBIGUOUS',
        `name: ${records.length} properties are named ${name}`,
        {
          hint: 'Properties with the same name exist in several scopes; change the one you mean in the ServiceNow UI.',
        },
      );
    }
    const existing: SnRecord | undefined = records[0];
    const effectiveType = existing === undefined ? (args.type ?? 'string') : text(existing['type']);
    if (PASSWORD_TYPE.test(effectiveType)) {
      throw new ValidationError(
        'name',
        `${name} is a password property: never written`,
        'FIELD_FORBIDDEN',
      );
    }
    if (existing !== undefined && args.type !== undefined && args.type !== effectiveType) {
      throw new ValidationError(
        'type',
        `${name} already has type ${effectiveType}; type can only be given when creating`,
      );
    }
    if (effectiveType === 'boolean' && args.value !== 'true' && args.value !== 'false') {
      throw new ValidationError('value', 'a boolean property takes true or false');
    }
    if (effectiveType === 'integer' && !/^-?\d{1,18}$/.test(args.value)) {
      throw new ValidationError('value', 'an integer property takes a whole number');
    }

    const plan = await planFor(ctx, args.updateSetId);
    const switched = await applyUpdateSetPlan(client, plan);
    const params = { sysparm_fields: 'sys_id,name,type', sysparm_exclude_reference_link: true };
    let sysId: string;
    let created = false;
    if (existing === undefined) {
      const res = await client.request<{ result?: { sys_id?: unknown } } | null>(
        'POST',
        tableUrl(client.origin, TABLE, params),
        {
          body: {
            json: {
              name,
              value: args.value,
              type: effectiveType,
              ...(args.description === undefined ? {} : { description: args.description }),
            },
          },
        },
      );
      sysId = text(res.body?.result?.sys_id);
      created = true;
    } else {
      sysId = text(existing['sys_id']);
      await client.request('PATCH', tableRecordUrl(client.origin, TABLE, sysId, params), {
        kind: 'record',
        body: {
          json: {
            value: args.value,
            ...(args.description === undefined ? {} : { description: args.description }),
          },
        },
      });
    }
    if (!SYS_ID.test(sysId)) {
      throw new SnError('SN_UNAVAILABLE', 'ServiceNow returned a property without a sys_id');
    }
    const landing = await verifyLanding(client, TABLE, sysId, plan);
    return {
      ...resultBase(ctx),
      name,
      sysId,
      type: effectiveType,
      created,
      ...landing,
      ...(switched === undefined ? {} : { updateSetSwitched: switched }),
    };
  },
});
