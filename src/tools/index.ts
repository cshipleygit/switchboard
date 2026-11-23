/**
 * Every tool module, listed explicitly (SPEC §2.2: no dynamic discovery from disk).
 * Later milestones add their modules here.
 */
import type { ToolDefinition } from '../server/define-tool.js';
import { ATF_TOOLS } from './atf/index.js';
import { CHANGE_TOOLS } from './change/index.js';
import { CATALOG_TOOLS } from './catalog/index.js';
import { CATALOG_ADMIN_TOOLS } from './catalogadmin/index.js';
import { CMDB_TOOLS } from './cmdb/index.js';
import { DEV_TOOLS } from './dev/index.js';
import { FLOW_TOOLS } from './flow/index.js';
import { GENERIC_READ_TOOLS, GENERIC_WRITE_TOOLS } from './generic/index.js';
import { IDENTITY_TOOLS } from './identity/index.js';
import { INCIDENT_TOOLS } from './incident/index.js';
import { KNOWLEDGE_TOOLS } from './knowledge/index.js';
import { META_TOOLS } from './meta/index.js';
import { PROBLEM_TOOLS } from './problem/index.js';
import { REPORTING_TOOLS } from './reporting/index.js';
import { UPDATE_SET_TOOLS } from './updateset/index.js';

export const ALL_TOOLS: readonly ToolDefinition[] = [
  ...META_TOOLS,
  ...GENERIC_READ_TOOLS,
  ...GENERIC_WRITE_TOOLS,
  ...INCIDENT_TOOLS,
  ...PROBLEM_TOOLS,
  ...CHANGE_TOOLS,
  ...CATALOG_TOOLS,
  ...KNOWLEDGE_TOOLS,
  ...CMDB_TOOLS,
  ...UPDATE_SET_TOOLS,
  ...FLOW_TOOLS,
  ...REPORTING_TOOLS,
  ...IDENTITY_TOOLS,
  ...DEV_TOOLS,
  ...CATALOG_ADMIN_TOOLS,
  ...ATF_TOOLS,
];
