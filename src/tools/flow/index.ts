import type { ToolDefinition } from '../../server/define-tool.js';
import { flowActionList, flowExecutionGet, flowExecutionList, flowGet, flowList } from './read.js';

/** SPEC §8.12: Flow Designer, read only (5 of the 9 tools; the other 4 are reporting). */
export const FLOW_TOOLS: readonly ToolDefinition[] = [
  flowList,
  flowGet,
  flowExecutionList,
  flowExecutionGet,
  flowActionList,
];
