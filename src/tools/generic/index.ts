import type { ToolDefinition } from '../../server/define-tool.js';
import { attachmentDelete, attachmentUpload } from './attachment-writes.js';
import { attachmentDownload, attachmentList } from './attachments.js';
import { tableAggregate } from './aggregate.js';
import { journalList } from './journal.js';
import { choiceList, recordLookup } from './lookup.js';
import { tableGet, tableQuery } from './records.js';
import { tableFind, tableSchema } from './schema.js';
import { tableCreate, tableDelete, tableUpdate } from './writes.js';

/** SPEC §8.2, read tools (10). */
export const GENERIC_READ_TOOLS: readonly ToolDefinition[] = [
  tableQuery,
  tableGet,
  tableAggregate,
  tableSchema,
  tableFind,
  choiceList,
  recordLookup,
  journalList,
  attachmentList,
  attachmentDownload,
];

/** SPEC §8.2, write tools (5): tier `by_table`, classified per call (SPEC §6.3). */
export const GENERIC_WRITE_TOOLS: readonly ToolDefinition[] = [
  tableCreate,
  tableUpdate,
  tableDelete,
  attachmentUpload,
  attachmentDelete,
];

// Helpers for domain tools (M12+): shaped queries and record reads, journals, attachments,
// the table dictionary and the lookup fields. Choices and reference resolution live in `sn/`.
export { aggregate } from './aggregate.js';
export { attachmentInfo, listAttachments } from './attachments.js';
export type { AttachmentInfo, AttachmentPage, ListAttachmentsParams } from './attachments.js';
export {
  displayMode,
  fitList,
  resolveLimit,
  resultBase,
  secretFields,
  shapeOptions,
} from './common.js';
export { readJournal } from './journal.js';
export type { JournalEntry, JournalPage, JournalType, ReadJournalParams } from './journal.js';
export { getRecord, queryRecords } from './records.js';
export type { GetRecordParams, QueryRecordsParams } from './records.js';
export { lookupFields, readTableSchema } from './schema.js';
export type { FieldInfo, LookupFields, TableSchema } from './schema.js';
