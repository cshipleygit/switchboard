import type { ToolDefinition } from '../../server/define-tool.js';
import { kbArticleGet, kbListBases, kbSearch } from './read.js';
import { kbArticleCreate, kbArticleUpdate } from './write.js';

/** SPEC §8.7: five knowledge tools. */
export const KNOWLEDGE_TOOLS: readonly ToolDefinition[] = [
  kbSearch,
  kbArticleGet,
  kbListBases,
  kbArticleCreate,
  kbArticleUpdate,
];
