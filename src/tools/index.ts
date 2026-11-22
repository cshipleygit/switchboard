/**
 * Every tool module, listed explicitly (SPEC §2.2: no dynamic discovery from disk).
 * Later milestones add their modules here.
 */
import type { ToolDefinition } from '../server/define-tool.js';
import { GENERIC_READ_TOOLS, GENERIC_WRITE_TOOLS } from './generic/index.js';
import { META_TOOLS } from './meta/index.js';

export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...META_TOOLS,
  ...GENERIC_READ_TOOLS,
  ...GENERIC_WRITE_TOOLS,
];
