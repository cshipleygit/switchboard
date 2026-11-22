import type { ToolDefinition } from '../../server/define-tool.js';
import { approvalDecide, approvalList } from './approvals.js';
import { catalogItemGet, catalogOrder, catalogSearch } from './items.js';
import { requestItemGet, requestSearch } from './requests.js';

/** SPEC §8.6: seven catalog, request and approval tools. */
export const CATALOG_TOOLS: readonly ToolDefinition[] = [
  catalogSearch,
  catalogItemGet,
  catalogOrder,
  requestSearch,
  requestItemGet,
  approvalList,
  approvalDecide,
];
