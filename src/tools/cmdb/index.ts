import type { ToolDefinition } from '../../server/define-tool.js';
import {
  cmdbCiGet,
  cmdbCiRelations,
  cmdbCiSearch,
  cmdbClassDescribe,
  cmdbClassList,
} from './read.js';
import { cmdbCiUpdate, cmdbCiUpsert, cmdbRelationAdd, cmdbRelationDelete } from './write.js';

/** SPEC §8.9: CMDB (9 tools). */
export const CMDB_TOOLS: readonly ToolDefinition[] = [
  cmdbClassList,
  cmdbClassDescribe,
  cmdbCiSearch,
  cmdbCiGet,
  cmdbCiRelations,
  cmdbCiUpsert,
  cmdbCiUpdate,
  cmdbRelationAdd,
  cmdbRelationDelete,
];
