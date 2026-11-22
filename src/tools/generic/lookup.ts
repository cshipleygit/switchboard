/**
 * `choice_list` and `record_lookup` (SPEC §8.2). They are the first callers of `ChoiceCache`
 * (`sn/choices.ts`) and `resolveReference` (`sn/references.ts`).
 */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { servicesFor } from '../../sn/services.js';
import { resolveReference } from '../../sn/references.js';
import { ValidationError } from '../../validation/errors.js';
import { SYS_ID, fieldName, tableName } from '../../validation/identifiers.js';
import { resultBase, tableInput } from './common.js';
import { getRecord } from './records.js';
import { lookupFields } from './schema.js';

export const choiceList = defineTool({
  name: 'choice_list',
  title: 'List field choices',
  description:
    'List the valid choices (label and stored value) of a choice field such as incident.state or incident.priority. Use it to find the value to put in a query or update. Choices defined on a parent table (e.g. task) are included.',
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    field: z
      .string()
      .regex(/^[a-z_][a-z0-9_]{0,79}$/, 'must be a field name')
      .describe('Choice field name, e.g. state.'),
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const field = fieldName(args.field);
    const client = await ctx.instance.client();
    const choices = await servicesFor(client).choices.choices(table, field);
    return {
      ...resultBase(ctx),
      table,
      field,
      count: choices.length,
      choices: choices.map((c) => ({ label: c.label, value: c.value })),
      ...(choices.length === 0
        ? { note: 'No active choices found. The field may not be a choice field.' }
        : {}),
    };
  },
});

const NUMBER_LIKE = /^[A-Za-z]{2,8}[0-9]{4,12}$/;

export const recordLookup = defineTool({
  name: 'record_lookup',
  title: 'Look up a record',
  description:
    "Turn a record number (e.g. INC0010001) or a display value (e.g. a user's name) into the record's sys_id. A sys_id is checked and echoed back. Exact match only; more than one match returns REFERENCE_AMBIGUOUS with candidates.",
  group: 'generic_read',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput,
    value: z.string().min(1).max(200).describe('A record number, a display value, or a sys_id.'),
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const client = await ctx.instance.client();
    const value = args.value.trim();

    if (SYS_ID.test(value)) {
      await getRecord(ctx, { table, sysId: value, fields: ['sys_id'] });
      return { ...resultBase(ctx), table, sysId: value, matchedOn: 'sys_id' };
    }

    // Look the field up in the dictionary: a query on a field the table lacks is silently
    // ignored by ServiceNow and would match every record.
    const found = await lookupFields(ctx, table);
    const wantsNumber = found.hasNumber && NUMBER_LIKE.test(value);
    const field = wantsNumber
      ? 'number'
      : (found.displayField ?? (found.hasNumber ? 'number' : undefined));
    if (field === undefined) {
      throw new ValidationError('table', `${table} has no number or display field to look up by`);
    }
    const resolved = await resolveReference(
      client,
      { table, matchFields: [field], displayField: field },
      wantsNumber ? value.toUpperCase() : value,
      'value',
    );
    return {
      ...resultBase(ctx),
      table,
      sysId: resolved.sysId,
      matchedOn: field,
      ...(resolved.display === undefined ? {} : { display: resolved.display }),
    };
  },
});
