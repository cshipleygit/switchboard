import type { ToolDefinition } from '../../server/define-tool.js';
import { problemGet, problemSearch } from './read.js';
import { problemCreate, problemLinkIncident, problemUpdate } from './write.js';

/** SPEC §8.4: five problem tools. */
export const PROBLEM_TOOLS: readonly ToolDefinition[] = [
  problemSearch,
  problemGet,
  problemCreate,
  problemUpdate,
  problemLinkIncident,
];
