import { describe, expect, it } from 'vitest';
import { PROFILES, type InstanceConfig, type Profile } from '../../../src/config/schema.js';
import {
  PROFILE_RULES,
  TOOL_GROUPS,
  filterTools,
  includedByProfiles,
  tierUsableAnywhere,
} from '../../../src/permissions/profiles.js';
import { knownRoles, unknownRoles } from '../../../src/permissions/roles.js';
import { resolveTierState, type InstanceTierState } from '../../../src/permissions/tiers.js';
import { SPEC_CATALOG } from '../../fixtures/spec-catalog.js';

type TierInput = Pick<InstanceConfig, 'environment' | 'tiers' | 'production'>;
const OPTS = { allowProductionElevated: false, readOnly: false, configSource: 'file' } as const;

function state(alias: string, input: Partial<TierInput> = {}): InstanceTierState {
  return resolveTierState(
    alias,
    {
      environment: 'development',
      tiers: [],
      production: { allowTiers: [] },
      ...input,
    },
    OPTS,
  );
}

const ALL_TIERS = state('dev', { tiers: ['ai', 'atf', 'cmdb_write', 'elevated', 'write'] });

function count(profiles: Profile[]): number {
  return filterTools(SPEC_CATALOG, { profiles, tierStates: [ALL_TIERS] }).visible.length;
}

describe('SPEC catalogue fixture', () => {
  it('has 116 unique tools in the 16 groups', () => {
    expect(SPEC_CATALOG).toHaveLength(116);
    expect(new Set(SPEC_CATALOG.map((t) => t.name)).size).toBe(116);
    expect(new Set(SPEC_CATALOG.map((t) => t.group))).toEqual(new Set(TOOL_GROUPS));
  });
});

describe('profiles (SPEC §9 counts)', () => {
  const EXPECTED: Record<Profile, number> = {
    minimal: 18,
    service_desk: 35,
    standard: 58,
    itsm: 62,
    developer: 67,
    cmdb: 31,
    consultant: 83,
    admin: 116,
  };

  it.each(PROFILES.map((p) => [p, EXPECTED[p]] as const))('%s has %i tools', (profile, n) => {
    expect(count([profile])).toBe(n);
  });

  it('every profile has a rule', () => {
    expect(Object.keys(PROFILE_RULES).sort()).toEqual([...PROFILES].sort());
  });

  it('the consultant read count is 66 (all read tools)', () => {
    expect(SPEC_CATALOG.filter((t) => t.tier === 'read')).toHaveLength(66);
  });

  it('profiles combine as a union', () => {
    // Shared: meta, generic_read, generic_write (18) and reporting (4).
    expect(count(['developer', 'cmdb'])).toBe(67 + 31 - 22);
    expect(count(['standard', 'minimal'])).toBe(58);
    expect(count(['consultant', 'admin'])).toBe(116);
  });

  it('service_desk keeps only the read tools of identity', () => {
    const names = filterTools(SPEC_CATALOG, {
      profiles: ['service_desk'],
      tierStates: [ALL_TIERS],
    }).visible.map((t) => t.name);
    expect(names).toContain('user_get');
    expect(names).not.toContain('group_member_add');
    expect(names).not.toContain('role_grant');
    expect(names).toContain('incident_create');
  });

  it('includedByProfiles handles an empty profile list', () => {
    expect(includedByProfiles({ name: 'x', group: 'meta', tier: 'read' }, [])).toBe(false);
  });
});

describe('tierUsableAnywhere', () => {
  it('read is always usable', () => {
    expect(tierUsableAnywhere('read', [])).toBe(true);
  });

  it('a static tier needs one instance with it active', () => {
    const states = [state('a'), state('b', { tiers: ['write'] })];
    expect(tierUsableAnywhere('write', states)).toBe(true);
    expect(tierUsableAnywhere('elevated', states)).toBe(false);
  });

  it('by_table needs any write-capable tier, not ai', () => {
    expect(tierUsableAnywhere('by_table', [state('a', { tiers: ['ai'] })])).toBe(false);
    expect(tierUsableAnywhere('by_table', [state('a', { tiers: ['atf'] })])).toBe(true);
    expect(tierUsableAnywhere('by_table', [state('a', { tiers: ['cmdb_write'] })])).toBe(true);
  });

  it('a tier blocked by production rules does not count', () => {
    const prod = state('prod', { environment: 'production', tiers: ['write'] });
    expect(tierUsableAnywhere('write', [prod])).toBe(false);
  });
});

describe('filterTools', () => {
  it('read-only config keeps the read tools and explains the rest', () => {
    const result = filterTools(SPEC_CATALOG, {
      profiles: ['standard'],
      tierStates: [state('dev')],
    });
    expect(result.visible.every((t) => t.tier === 'read')).toBe(true);
    expect(result.visible).toHaveLength(3 + 10 + 2 + 2 + 5 + 5 + 3 + 4);
    const byName = new Map(result.hidden.map((h) => [h.name, h]));
    expect(byName.get('table_create')).toEqual({
      name: 'table_create',
      reason: 'tier',
      detail: 'no write-capable tier is enabled on any instance',
    });
    expect(byName.get('incident_create')?.detail).toBe('tier write is not enabled on any instance');
    expect(byName.get('flow_list')).toEqual({
      name: 'flow_list',
      reason: 'profile',
      detail: 'group flow is not in the active profiles (standard)',
    });
    expect(result.visible.length + result.hidden.length).toBe(116);
  });

  it('returns both lists sorted by name, whatever the input order', () => {
    const shuffled = [...SPEC_CATALOG].reverse();
    const { visible, hidden } = filterTools(shuffled, {
      profiles: ['admin'],
      tierStates: [state('dev', { tiers: ['write'] })],
    });
    const v = visible.map((t) => t.name);
    const h = hidden.map((t) => t.name);
    expect(v).toEqual([...v].sort());
    expect(h).toEqual([...h].sort());
  });

  it('keeps duplicate names stable', () => {
    const dup = [
      { name: 'b', group: 'meta', tier: 'read' },
      { name: 'a', group: 'meta', tier: 'read' },
      { name: 'a', group: 'meta', tier: 'read' },
    ] as const;
    const { visible } = filterTools(dup, { profiles: ['minimal'], tierStates: [] });
    expect(visible.map((t) => t.name)).toEqual(['a', 'a', 'b']);
  });
});

describe('role filter step (SPEC §2.5 step 3)', () => {
  const tools = [
    { name: 'incident_create', group: 'incident', tier: 'read', requiredRoles: ['itil'] },
    { name: 'incident_get', group: 'incident', tier: 'read' },
    { name: 'table_query', group: 'generic_read', tier: 'read' },
  ] as const;
  const input = (roleStates?: Parameters<typeof filterTools>[1]['roleStates']) => ({
    profiles: ['standard'] as Profile[],
    tierStates: [state('dev')],
    ...(roleStates === undefined ? {} : { roleStates }),
  });

  it('hides a tool whose required roles every known instance lacks, with the reason', () => {
    const result = filterTools(tools, input([knownRoles(['knowledge'])]));
    expect(result.visible.map((t) => t.name)).toEqual(['incident_get', 'table_query']);
    expect(result.hidden).toEqual([
      {
        name: 'incident_create',
        reason: 'missing_role',
        detail: "on every instance the identity's roles include none of itil or admin",
        requiredRoles: ['itil'],
      },
    ]);
  });

  it('keeps it when any instance holds a role, holds admin, or is unknown', () => {
    for (const states of [
      [knownRoles([]), knownRoles(['itil'])],
      [knownRoles(['admin'])],
      [knownRoles([]), unknownRoles('auth')],
    ]) {
      expect(filterTools(tools, input(states)).visible).toHaveLength(3);
    }
  });

  it('keeps everything without role states (roleFilter off)', () => {
    expect(filterTools(tools, input()).visible).toHaveLength(3);
  });

  it('runs after the profile and tier steps', () => {
    const result = filterTools(tools, { ...input([knownRoles([])]), profiles: ['minimal'] });
    expect(result.hidden.find((h) => h.name === 'incident_create')?.reason).toBe('profile');
  });
});
