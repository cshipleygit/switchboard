import type { ToolDefinition } from '../../server/define-tool.js';
import {
  devArtifactCreate,
  devArtifactGet,
  devArtifactList,
  devArtifactUpdate,
} from './artifacts.js';
import { propertyGet, propertySet } from './properties.js';
import { scriptSearch } from './search.js';

/** SPEC §8.11, developer artifacts and properties (7). */
export const DEV_TOOLS: readonly ToolDefinition[] = [
  devArtifactList,
  devArtifactGet,
  devArtifactCreate,
  devArtifactUpdate,
  scriptSearch,
  propertyGet,
  propertySet,
];
