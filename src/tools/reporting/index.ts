import type { ToolDefinition } from '../../server/define-tool.js';
import { paScorecardGet, reportGet, reportList, reportRun } from './read.js';

/** SPEC §8.12: reporting (4 of the 9 tools; the other 5 are Flow Designer). */
export const REPORTING_TOOLS: readonly ToolDefinition[] = [
  reportList,
  reportGet,
  reportRun,
  paScorecardGet,
];
