import type { ToolDefinition } from '../../server/define-tool.js';
import { cicdProgressGet, updateSetCurrentGet, updateSetGet, updateSetList } from './read.js';
import {
  updateSetBackOut,
  updateSetCommit,
  updateSetComplete,
  updateSetCreate,
  updateSetPreview,
  updateSetRetrieve,
  updateSetSetCurrent,
} from './write.js';

/** SPEC §8.10: update sets and CI/CD (11 tools). */
export const UPDATE_SET_TOOLS: readonly ToolDefinition[] = [
  updateSetList,
  updateSetGet,
  updateSetCurrentGet,
  updateSetCreate,
  updateSetSetCurrent,
  updateSetComplete,
  updateSetRetrieve,
  updateSetPreview,
  updateSetCommit,
  updateSetBackOut,
  cicdProgressGet,
];
