import { describe, expect, it } from 'vitest';
import {
  ADMIN_ROLE,
  ROLE_UNKNOWN_DETAIL,
  formatRoleChoice,
  hiddenByRoles,
  holdsAnyRole,
  knownRoles,
  lacksRequiredRoles,
  missingRoleHint,
  unknownRoles,
  type RoleUnknownReason,
} from '../../../src/permissions/roles.js';

const ITIL = knownRoles(['itil', 'knowledge']);
const NONE = knownRoles([]);
const ADMIN = knownRoles([ADMIN_ROLE]);
const UNKNOWN = unknownRoles('timeout');

describe('role states', () => {
  it('builds known and unknown states', () => {
    expect(ITIL).toEqual({ status: 'known', roles: new Set(['itil', 'knowledge']) });
    expect(UNKNOWN).toEqual({ status: 'unknown', reason: 'timeout' });
  });

  it('has a detail for every unknown reason', () => {
    const reasons: RoleUnknownReason[] = [
      'role_filter_off',
      'auth',
      'timeout',
      'limit_reached',
      'no_user',
      'error',
    ];
    for (const r of reasons) expect(ROLE_UNKNOWN_DETAIL[r]).toMatch(/\S/);
  });
});

describe('holdsAnyRole', () => {
  it('is any-of, and admin holds every role', () => {
    expect(holdsAnyRole(new Set(['itil']), ['itil', 'sn_incident_write'])).toBe(true);
    expect(holdsAnyRole(new Set(['knowledge']), ['itil'])).toBe(false);
    expect(holdsAnyRole(new Set([ADMIN_ROLE]), ['itil'])).toBe(true);
  });
});

describe('lacksRequiredRoles', () => {
  it('never lacks when nothing is required', () => {
    expect(lacksRequiredRoles(NONE, undefined)).toBe(false);
    expect(lacksRequiredRoles(NONE, [])).toBe(false);
  });
  it('never lacks when roles are unknown (fail open)', () => {
    expect(lacksRequiredRoles(UNKNOWN, ['itil'])).toBe(false);
  });
  it('lacks only when known roles include none of the required ones', () => {
    expect(lacksRequiredRoles(NONE, ['itil'])).toBe(true);
    expect(lacksRequiredRoles(ITIL, ['itil'])).toBe(false);
    expect(lacksRequiredRoles(ADMIN, ['itil'])).toBe(false);
  });
});

describe('hiddenByRoles', () => {
  it('hides only when every instance is known and lacks the roles', () => {
    expect(hiddenByRoles(['itil'], [NONE, NONE])).toBe(true);
    expect(hiddenByRoles(['itil'], [NONE, ITIL])).toBe(false);
    expect(hiddenByRoles(['itil'], [NONE, UNKNOWN])).toBe(false);
  });
  it('never hides tools without required roles, or with no instances', () => {
    expect(hiddenByRoles(undefined, [NONE])).toBe(false);
    expect(hiddenByRoles([], [NONE])).toBe(false);
    expect(hiddenByRoles(['itil'], [])).toBe(false);
  });
});

describe('formatRoleChoice and missingRoleHint', () => {
  it('lists the roles with admin last, without duplicates', () => {
    expect(formatRoleChoice(['itil'])).toBe('itil or admin');
    expect(formatRoleChoice(['itil', 'sn_incident_write', 'itil'])).toBe(
      'itil, sn_incident_write or admin',
    );
    expect(formatRoleChoice(['admin', 'itil'])).toBe('itil or admin');
    expect(formatRoleChoice(['admin'])).toBe('admin');
  });
  it('names the instance and the roles (SPEC §7.7)', () => {
    expect(missingRoleHint('dev', ['itil'])).toMatch(
      /^Your roles on dev don't include itil or admin\./,
    );
  });
});
