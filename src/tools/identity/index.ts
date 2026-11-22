import type { ToolDefinition } from '../../server/define-tool.js';
import { groupGet, groupSearch, userGet, userSearch } from './read.js';
import { groupMemberAdd, groupMemberRemove, roleGrant, roleRevoke } from './write.js';

/** SPEC §8.8: users, groups and roles (8 tools). */
export const IDENTITY_TOOLS: readonly ToolDefinition[] = [
  userSearch,
  userGet,
  groupSearch,
  groupGet,
  groupMemberAdd,
  groupMemberRemove,
  roleGrant,
  roleRevoke,
];
