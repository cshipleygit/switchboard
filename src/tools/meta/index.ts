import type { ToolDefinition } from '../../server/define-tool.js';
import { instanceCheck } from './instance-check.js';
import { instanceList } from './instance-list.js';
import { permissionsDescribe } from './permissions-describe.js';

/** SPEC §8.1. */
export const META_TOOLS: readonly ToolDefinition[] = [
  instanceList,
  instanceCheck,
  permissionsDescribe,
];
