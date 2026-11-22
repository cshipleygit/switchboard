import type { ToolDefinition } from '../../server/define-tool.js';
import {
  changeConflictStatus,
  changeGet,
  changeNextStates,
  changeSearch,
  changeTemplatesList,
} from './read.js';
import { changeConflictCheck, changeCreate, changeTaskCreate, changeUpdate } from './write.js';

/** SPEC §8.5: nine change tools. */
export const CHANGE_TOOLS: readonly ToolDefinition[] = [
  changeSearch,
  changeGet,
  changeCreate,
  changeUpdate,
  changeNextStates,
  changeTemplatesList,
  changeTaskCreate,
  changeConflictCheck,
  changeConflictStatus,
];
