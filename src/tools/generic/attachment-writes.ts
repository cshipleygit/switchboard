/**
 * `attachment_upload` and `attachment_delete` (SPEC §8.2). Both take the tier of the table the
 * file is (or will be) attached to (SPEC §6.3). Uploads come from `text`, `base64` or a `path`
 * inside `uploads.allowedDirs` (SPEC §12.3), at most 10 MiB decoded (§10.4).
 */
import * as z from 'zod/v4';
import type { Tier } from '../../config/schema.js';
import { defineTool, instanceInput, type ToolContext } from '../../server/define-tool.js';
import { assertTiers } from '../../permissions/tiers.js';
import { SnError } from '../../sn/errors.js';
import { attachmentUploadUrl, attachmentUrl } from '../../sn/urls.js';
import { ValidationError } from '../../validation/errors.js';
import { TABLE_NAME, sysId, tableName } from '../../validation/identifiers.js';
import { MAX_UPLOAD_BYTES, readContainedFile } from '../../validation/paths.js';
import { attachmentInfo } from './attachments.js';
import { resultBase, sysIdInput, tableInput, unexpectedShape } from './common.js';
import { classifyTarget, readExisting, recordLabel, summaryOf } from './write-common.js';

const MAX_FILE_NAME_CHARS = 200;
/** No path separators, reserved characters or control characters. */
const FORBIDDEN_FILE_NAME_CHARS = /[/\\:*?"<>|\p{Cc}\p{Cf}]/u;
const CONTENT_TYPE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/i;
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;
/** Base64 of 10 MiB, plus room for line breaks. */
const MAX_BASE64_CHARS = Math.ceil(MAX_UPLOAD_BYTES / 3) * 4 + 300_000;

function fileNameOf(value: string): string {
  const name = value.trim();
  if (name === '' || name === '.' || name === '..') {
    throw new ValidationError('fileName', 'must be a file name such as notes.txt');
  }
  if (FORBIDDEN_FILE_NAME_CHARS.test(name)) {
    throw new ValidationError('fileName', 'must not contain path separators or / \\ : * ? " < > |');
  }
  return name;
}

function tooLarge(argument: string): ValidationError {
  return new ValidationError(argument, `must be at most ${MAX_UPLOAD_BYTES} bytes decoded`);
}

interface ContentSource {
  readonly text?: string | undefined;
  readonly base64?: string | undefined;
  readonly path?: string | undefined;
}

/** Which of `text` / `base64` / `path` was given. Exactly one is allowed. */
function sourceOf(args: ContentSource): 'text' | 'base64' | 'path' {
  const given = (['text', 'base64', 'path'] as const).filter((k) => args[k] !== undefined);
  if (given.length !== 1) {
    throw new ValidationError(given[1] ?? 'text', 'give exactly one of text, base64 or path');
  }
  return given[0] as 'text' | 'base64' | 'path';
}

/** The bytes to upload. A refused `path` is `PATH_FORBIDDEN` (SPEC §8.2, §12.3). */
async function contentOf(ctx: ToolContext, args: ContentSource): Promise<Buffer> {
  const source = sourceOf(args);
  if (source === 'text') {
    const bytes = Buffer.from(args.text as string, 'utf8');
    if (bytes.length > MAX_UPLOAD_BYTES) throw tooLarge('text');
    return bytes;
  }
  if (source === 'base64') {
    const compact = (args.base64 as string).replace(/\s+/g, '');
    if (compact.length % 4 !== 0 || !BASE64.test(compact)) {
      throw new ValidationError(
        'base64',
        'must be standard base64 (A–Z, a–z, 0–9, +, /, = padding)',
      );
    }
    const bytes = Buffer.from(compact, 'base64');
    if (bytes.length > MAX_UPLOAD_BYTES) throw tooLarge('base64');
    return bytes;
  }
  try {
    return await readContainedFile(args.path, ctx.runtime.config.uploads.allowedDirs, 'path');
  } catch (err) {
    if (!(err instanceof ValidationError)) throw err;
    throw new SnError('PATH_FORBIDDEN', err.message, {
      hint: 'Only absolute paths to regular files inside uploads.allowedDirs (config) can be uploaded, up to 10 MiB.',
      data: { argument: 'path' },
    });
  }
}

export const attachmentUpload = defineTool({
  name: 'attachment_upload',
  title: 'Upload an attachment',
  description:
    'Attach a file to a record (table + sys_id). Give the content as text, as base64, or as an absolute path inside the configured upload directories (uploads.allowedDirs); at most 10 MiB. The tier is that of the record’s table.',
  group: 'generic_write',
  tier: 'by_table',
  inputSchema: z.object({
    instance: instanceInput,
    table: tableInput.describe('Table of the record to attach the file to.'),
    sysId: sysIdInput.describe('sys_id of that record.'),
    fileName: z.string().min(1).max(MAX_FILE_NAME_CHARS).describe('File name, e.g. notes.txt.'),
    contentType: z
      .string()
      .max(255)
      .describe('Media type, e.g. text/plain, application/pdf, image/png.'),
    text: z.string().max(MAX_UPLOAD_BYTES).optional().describe('Content as UTF-8 text.'),
    base64: z.string().max(MAX_BASE64_CHARS).optional().describe('Content as base64.'),
    path: z
      .string()
      .max(4096)
      .optional()
      .describe('Absolute path of a file inside uploads.allowedDirs (off unless configured).'),
  }),
  handler: async (args, ctx) => {
    const table = tableName(args.table);
    const id = sysId(args.sysId, 'sysId');
    const fileName = fileNameOf(args.fileName);
    if (!CONTENT_TYPE.test(args.contentType)) {
      throw new ValidationError(
        'contentType',
        'must be a media type such as text/plain, without parameters',
      );
    }
    sourceOf(args);
    const target = await classifyTarget(ctx, table);
    // NOT_FOUND before uploading: the Attachment API doesn't check that the record exists.
    const existing = await readExisting(ctx, table, id, ['sys_id', 'number']);
    const content = await contentOf(ctx, args);
    const label = recordLabel(existing, new Set());

    const stop = ctx.gate({
      tiers: target.tiers,
      summary: summaryOf({
        action: `Attach ${fileName} (${args.contentType}, ${content.length} bytes)`,
        target: `${table} ${label === undefined ? id : `${label} (${id})`}`,
        irreversible: false,
      }),
    });
    if (stop !== undefined) return stop;

    const client = await ctx.instance.client();
    const res = await client.request<{ result?: unknown } | null>(
      'POST',
      attachmentUploadUrl(client.origin, {
        table_name: table,
        table_sys_id: id,
        file_name: fileName,
      }),
      { body: { raw: content, contentType: args.contentType } },
    );
    const record = res.body?.result;
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw unexpectedShape(res.status);
    }
    return {
      ...resultBase(ctx),
      tier: target.tiers.join('+'),
      attachment: attachmentInfo(record as Record<string, unknown>),
    };
  },
});

/** Image-field attachments are stored under `ZZ_YY<table>`; their tier is the table's. */
const IMAGE_FIELD_PREFIX = 'ZZ_YY';

export const attachmentDelete = defineTool({
  name: 'attachment_delete',
  title: 'Delete an attachment',
  description:
    'Delete one attachment by its sys_id (from attachment_list). The tier is that of the table the file is attached to. The file cannot be recovered from switchboard.',
  group: 'generic_write',
  tier: 'by_table',
  alwaysConfirm: true,
  inputSchema: z.object({
    instance: instanceInput,
    attachmentId: sysIdInput.describe('The attachment sys_id.'),
  }),
  handler: async (args, ctx) => {
    const id = sysId(args.attachmentId, 'attachmentId');
    const client = await ctx.instance.client();
    const meta = await client.get<{ result?: unknown }>(attachmentUrl(client.origin, id), {
      kind: 'record',
    });
    const record = meta.body?.result;
    if (record === null || typeof record !== 'object' || Array.isArray(record)) {
      throw unexpectedShape(meta.status);
    }
    const info = attachmentInfo(record as Record<string, unknown>);
    const owner = info.table.startsWith(IMAGE_FIELD_PREFIX)
      ? info.table.slice(IMAGE_FIELD_PREFIX.length)
      : info.table;

    // A table name that isn't a plain table can't be classified: fail closed to elevated.
    let tiers: readonly Tier[];
    if (TABLE_NAME.test(owner)) {
      tiers = (await classifyTarget(ctx, owner)).tiers;
    } else {
      tiers = ['elevated'];
      assertTiers(ctx.instance.tierState, tiers);
    }

    const stop = ctx.gate({
      tiers,
      alwaysConfirm: true,
      summary: summaryOf({
        action: `Delete attachment ${info.fileName} (${info.sizeBytes} bytes)`,
        target: `${info.table || '(no table)'} ${info.tableSysId}`,
        irreversible: true,
      }),
    });
    if (stop !== undefined) return stop;

    await client.request('DELETE', attachmentUrl(client.origin, id), { kind: 'record' });
    return {
      ...resultBase(ctx),
      attachmentId: id,
      deleted: true,
      fileName: info.fileName,
      table: info.table,
      tableSysId: info.tableSysId,
      tier: tiers.join('+'),
    };
  },
});
