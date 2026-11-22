import type { ToolDefinition } from '../../server/define-tool.js';
import { catalogItemExport } from './export.js';
import { catalogItemBuild } from './item.js';
import { catalogVariableSetBuild } from './set.js';

/** SPEC §8.16, catalog authoring (3). */
export const CATALOG_ADMIN_TOOLS: readonly ToolDefinition[] = [
  catalogItemBuild,
  catalogVariableSetBuild,
  catalogItemExport,
];
