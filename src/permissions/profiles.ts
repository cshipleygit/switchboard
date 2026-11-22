/**
 * Tool groups, role-based profiles and the registration filter (SPEC §9, §2.5).
 *
 * A tool is registered when an active profile includes it, its tier is usable on at least one
 * instance, and the role filter doesn't hide it. Profiles combine as a union. "Read tools only" means tools whose static tier
 * is `read`.
 */
import type { Profile, Tier } from '../config/schema.js';
import { formatRoleChoice, hiddenByRoles, type RoleState } from './roles.js';
import { WRITE_CAPABLE_TIERS, isTierActive, type InstanceTierState } from './tiers.js';

export const TOOL_GROUPS = [
  'meta',
  'generic_read',
  'generic_write',
  'incident',
  'problem',
  'change',
  'catalog',
  'knowledge',
  'identity',
  'cmdb',
  'updateset',
  'dev',
  'flow',
  'reporting',
  'atf',
  'catalog_admin',
] as const;
export type ToolGroup = (typeof TOOL_GROUPS)[number];

/** A tool's static tier, or `by_table` for the generic writes classified at call time. */
export type ToolTier = Tier | 'by_table';

/** What the filter needs to know about a tool. */
export interface ToolDescriptor {
  readonly name: string;
  readonly group: ToolGroup;
  /** For tools with a tier resolver: the lowest tier the tool can need. */
  readonly tier: ToolTier;
  /** Any-of roles the tool needs (SPEC §6.2). Only domain tools declare it. */
  readonly requiredRoles?: readonly string[];
}

interface ProfileRule {
  /** Groups whose tools are all included. */
  readonly all: readonly ToolGroup[];
  /** Groups of which only the read tools are included. */
  readonly readOnly: readonly ToolGroup[];
}

const STANDARD: readonly ToolGroup[] = [
  'meta',
  'generic_read',
  'generic_write',
  'incident',
  'problem',
  'change',
  'catalog',
  'knowledge',
  'identity',
];

export const PROFILE_RULES: Readonly<Record<Profile, ProfileRule>> = {
  minimal: { all: ['meta', 'generic_read', 'generic_write'], readOnly: [] },
  service_desk: {
    all: ['meta', 'generic_read', 'incident', 'catalog', 'knowledge'],
    readOnly: ['identity'],
  },
  standard: { all: STANDARD, readOnly: [] },
  itsm: { all: [...STANDARD, 'reporting'], readOnly: [] },
  developer: {
    all: [
      'meta',
      'generic_read',
      'generic_write',
      'updateset',
      'dev',
      'flow',
      'reporting',
      'atf',
      'catalog_admin',
    ],
    readOnly: [],
  },
  cmdb: { all: ['meta', 'generic_read', 'generic_write', 'cmdb', 'reporting'], readOnly: [] },
  consultant: { all: ['updateset', 'atf'], readOnly: TOOL_GROUPS },
  admin: { all: TOOL_GROUPS, readOnly: [] },
};

/** True when any of `profiles` includes `tool`. */
export function includedByProfiles(tool: ToolDescriptor, profiles: readonly Profile[]): boolean {
  return profiles.some((p) => {
    const rule = PROFILE_RULES[p];
    if (rule.all.includes(tool.group)) return true;
    return tool.tier === 'read' && rule.readOnly.includes(tool.group);
  });
}

/** True when the tool's tier is usable on at least one instance (SPEC §2.5 item 2). */
export function tierUsableAnywhere(tier: ToolTier, states: readonly InstanceTierState[]): boolean {
  if (tier === 'read') return true;
  if (tier === 'by_table') {
    return states.some((s) => WRITE_CAPABLE_TIERS.some((t) => isTierActive(s, t)));
  }
  return states.some((s) => isTierActive(s, tier));
}

export type HiddenReason = 'profile' | 'tier' | 'missing_role';

export interface HiddenTool {
  readonly name: string;
  readonly reason: HiddenReason;
  /** Human-readable explanation for `permissions_describe`. */
  readonly detail: string;
  /** For `missing_role`: the tool's required roles. */
  readonly requiredRoles?: readonly string[];
}

export interface ToolFilterResult<T extends ToolDescriptor> {
  /** Tools to register, sorted by name. */
  readonly visible: readonly T[];
  /** Tools left out and why, sorted by name. */
  readonly hidden: readonly HiddenTool[];
}

export interface ToolFilterInput {
  readonly profiles: readonly Profile[];
  /** One state per configured instance. */
  readonly tierStates: readonly InstanceTierState[];
  /**
   * One role state per configured instance, for the role filter (SPEC §2.5 step 3). Leave it
   * out (or pass unknown states) when `roleFilter` is `"off"`.
   */
  readonly roleStates?: readonly RoleState[];
}

/** The registration filter: profiles, then tiers, then roles (SPEC §2.5, §9). */
export function filterTools<T extends ToolDescriptor>(
  tools: readonly T[],
  input: ToolFilterInput,
): ToolFilterResult<T> {
  const visible: T[] = [];
  const hidden: HiddenTool[] = [];
  const profileList = input.profiles.join(', ');
  for (const tool of [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (!includedByProfiles(tool, input.profiles)) {
      hidden.push({
        name: tool.name,
        reason: 'profile',
        detail: `group ${tool.group} is not in the active profiles (${profileList})`,
      });
    } else if (!tierUsableAnywhere(tool.tier, input.tierStates)) {
      hidden.push({
        name: tool.name,
        reason: 'tier',
        detail:
          tool.tier === 'by_table'
            ? 'no write-capable tier is enabled on any instance'
            : `tier ${tool.tier} is not enabled on any instance`,
      });
    } else if (hiddenByRoles(tool.requiredRoles, input.roleStates ?? [])) {
      const required = tool.requiredRoles as readonly string[];
      hidden.push({
        name: tool.name,
        reason: 'missing_role',
        detail: `on every instance the identity's roles include none of ${formatRoleChoice(required)}`,
        requiredRoles: required,
      });
    } else {
      visible.push(tool);
    }
  }
  return { visible, hidden };
}
