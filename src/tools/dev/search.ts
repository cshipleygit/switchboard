/** `script_search` (SPEC §8.11): finds text in script and body fields across artifact types. */
import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { SnError } from '../../sn/errors.js';
import { listRecords } from '../../sn/paging.js';
import { condition } from '../../validation/encoded-query.js';
import { resultBase } from '../generic/common.js';
import { ARTIFACTS, SCRIPT_TYPE_NAMES, type ArtifactType } from './types.js';

const MAX_HITS = 50;
const MAX_PER_TYPE = 20;
const SNIPPET_CHARS = 160;

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

interface Match {
  readonly field: string;
  readonly line: number;
  readonly snippet: string;
}

/** The first line of `body` that holds `needle` (case-insensitive). */
function firstMatch(field: string, body: string, needle: string): Match | undefined {
  const at = body.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return undefined;
  const line = body.slice(0, at).split('\n').length;
  const lineText = (body.split('\n')[line - 1] ?? '').trim();
  return {
    field,
    line,
    snippet: lineText.length > SNIPPET_CHARS ? `${lineText.slice(0, SNIPPET_CHARS)}…` : lineText,
  };
}

export const scriptSearch = defineTool({
  name: 'script_search',
  title: 'Search scripts',
  description:
    'Find text in script and body fields across artifact types (default: all that hold code). Returns at most 50 hits, 20 per type: type, sys_id, name and the matching field, line and a short snippet. Never returns whole scripts: use dev_artifact_get.',
  group: 'dev',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput,
    text: z.string().trim().min(3).max(200).describe('Text to find (at least 3 characters).'),
    types: z
      .array(z.enum(SCRIPT_TYPE_NAMES as [ArtifactType, ...ArtifactType[]]))
      .min(1)
      .max(20)
      .optional()
      .describe('Artifact types to search. Default: every type that holds script.'),
  }),
  handler: async (args, ctx) => {
    const client = await ctx.instance.client();
    const needle = args.text.trim();
    const types = [...new Set(args.types ?? SCRIPT_TYPE_NAMES)];
    const hits: Array<Record<string, unknown>> = [];
    const skipped: Array<{ type: string; code: string }> = [];
    let truncated = false;

    for (const type of types) {
      if (hits.length >= MAX_HITS) {
        truncated = true;
        break;
      }
      const def = ARTIFACTS[type];
      const query = def.scriptFields
        .map((f, i) => `${i === 0 ? '' : 'OR'}${condition(f, 'LIKE', needle, 'text')}`)
        .join('^');
      try {
        const limit = Math.min(MAX_PER_TYPE, MAX_HITS - hits.length);
        const { records } = await listRecords(client, def.table, {
          query,
          fields: ['sys_id', def.nameField, 'sys_scope.scope', ...def.scriptFields],
          limit,
        });
        if (records.length >= limit) truncated = true;
        for (const r of records.slice(0, limit)) {
          const matches = def.scriptFields.flatMap((f) => {
            const m = firstMatch(f, text(r[f]), needle);
            return m === undefined ? [] : [m];
          });
          hits.push({
            type,
            sysId: text(r['sys_id']),
            name: text(r[def.nameField]),
            scope: text(r['sys_scope.scope']),
            matches,
          });
        }
      } catch (err) {
        // One type may be hidden from this user by ACL; the rest of the search still counts.
        if (err instanceof SnError && err.code === 'SN_FORBIDDEN') {
          skipped.push({ type, code: err.code });
          continue;
        }
        throw err;
      }
    }
    return {
      ...resultBase(ctx),
      count: hits.length,
      ...(truncated ? { truncated: true } : {}),
      ...(skipped.length === 0 ? {} : { skipped }),
      hits,
    };
  },
});
