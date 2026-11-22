/** `request_search` and `request_item_get` (SPEC §8.6): requested items (`sc_req_item`). */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { resolveReference } from '../../sn/references.js';
import { servicesFor } from '../../sn/services.js';
import { condition, joinAnd } from '../../validation/encoded-query.js';
import { displayValueInput, fieldsInput, limitInput, offsetInput } from '../generic/common.js';
import { getRecord, queryRecords, resultBase } from '../generic/index.js';
import { idInput, resolveRecordId, USER_REFERENCE } from '../itsm/common.js';
import { asObject, displayOf, rawOf } from './common.js';

const LIST_FIELDS = [
  'sys_id',
  'number',
  'short_description',
  'cat_item',
  'state',
  'stage',
  'request',
  'requested_for',
  'quantity',
  'price',
  'opened_at',
];

const DETAIL_FIELDS = [
  ...LIST_FIELDS,
  'description',
  'opened_by',
  'approval',
  'assigned_to',
  'assignment_group',
  'due_date',
  'closed_at',
  'special_instructions',
];

export const requestSearch = defineTool({
  name: 'request_search',
  title: 'Search requested items',
  description:
    'Find requested items (RITMs), newest first. text matches the RITM number, short description, item name or request number. State is a label (see choice_list sc_req_item.state). requestedFor is a user name, email, full name or sys_id.',
  group: 'catalog',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    requestedForMe: z.boolean().optional().describe('Only items requested for the connected user.'),
    requestedFor: z
      .string()
      .max(200)
      .optional()
      .describe('Only items requested for this user (name, email, user name or sys_id).'),
    state: z.string().max(80).optional().describe('State label, e.g. "Open".'),
    text: z
      .string()
      .max(200)
      .optional()
      .describe('Words to find in the number, short description, item name or request number.'),
    limit: limitInput,
    offset: offsetInput,
    fields: fieldsInput,
    displayValue: displayValueInput,
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const { choices } = servicesFor(client);
    // The text group comes first: its ^OR joins must only touch its own conditions.
    const parts: string[] = [];
    if (args.text !== undefined && args.text.trim() !== '') {
      const text = args.text.trim();
      parts.push(
        [
          condition('number', 'LIKE', text, 'text'),
          `OR${condition('short_description', 'LIKE', text, 'text')}`,
          `OR${condition('cat_item.name', 'LIKE', text, 'text')}`,
          `OR${condition('request.number', 'LIKE', text, 'text')}`,
        ].join('^'),
      );
    }
    if (args.requestedForMe === true) parts.push('requested_for=javascript:gs.getUserID()');
    if (args.requestedFor !== undefined) {
      const user = await resolveReference(
        client,
        USER_REFERENCE,
        args.requestedFor,
        'requestedFor',
      );
      parts.push(`requested_for=${user.sysId}`);
    }
    if (args.state !== undefined) {
      parts.push(`state=${await choices.resolve('sc_req_item', 'state', args.state)}`);
    }
    return queryRecords(ctx, {
      table: 'sc_req_item',
      query: joinAnd(...parts),
      orderBy: { field: 'sys_created_on', desc: true },
      fields: args.fields ?? LIST_FIELDS,
      limit: args.limit,
      offset: args.offset,
      displayValue: args.displayValue,
    });
  },
});

/** Variable types whose stored value must not be shown (24 = Masked). */
const MASKED_TYPES = new Set(['24']);
const MAX_VARIABLES = 200;

export const requestItemGet = defineTool({
  name: 'request_item_get',
  title: 'Get a requested item',
  description:
    'Get one requested item (RITM) by number or sys_id, with the variable values entered when it was ordered (name, label, value). Masked variables are not shown.',
  group: 'catalog',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    id: idInput,
  }),
  handler: async (args, ctx) => {
    const sysId = await resolveRecordId(ctx, 'sc_req_item', args.id);
    const record = await getRecord(ctx, { table: 'sc_req_item', sysId, fields: DETAIL_FIELDS });
    const rows = await queryRecords(ctx, {
      table: 'sc_item_option_mtom',
      query: `request_item=${sysId}`,
      orderBy: { field: 'sc_item_option.order' },
      fields: [
        'sc_item_option.item_option_new.name',
        'sc_item_option.item_option_new.question_text',
        'sc_item_option.item_option_new.type',
        'sc_item_option.value',
      ],
      limit: MAX_VARIABLES,
      displayValue: 'both',
    });
    const entries = Array.isArray(rows['records']) ? (rows['records'] as unknown[]) : [];
    const variables = entries.flatMap((row) => {
      const o = asObject(row);
      if (o === undefined) return [];
      const name = rawOf(o['sc_item_option.item_option_new.name']);
      if (name === '') return [];
      const masked = MASKED_TYPES.has(rawOf(o['sc_item_option.item_option_new.type']));
      const value = o['sc_item_option.value'];
      const shown = displayOf(value);
      const stored = rawOf(value);
      return [
        {
          name,
          label: displayOf(o['sc_item_option.item_option_new.question_text']),
          value: masked ? '[masked]' : stored,
          ...(!masked && shown !== stored ? { display: shown } : {}),
        },
      ];
    });
    return {
      ...resultBase(ctx),
      table: 'sc_req_item',
      sysId,
      record,
      variables: {
        count: variables.length,
        ...(rows['truncated'] === true ? { truncated: true } : {}),
        items: variables,
      },
    };
  },
});
