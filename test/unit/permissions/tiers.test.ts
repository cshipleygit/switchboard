import { describe, expect, it } from 'vitest';
import type { InstanceConfig } from '../../../src/config/schema.js';
import {
  ALLOW_PRODUCTION_ELEVATED_FLAG,
  isProduction,
  productionBlock,
  productionLabel,
} from '../../../src/permissions/production.js';
import {
  OPT_IN_TIERS,
  assertTiers,
  isTierActive,
  resolveAllTierStates,
  resolveTierState,
  type TierPolicyOptions,
} from '../../../src/permissions/tiers.js';
import { SnError } from '../../../src/sn/errors.js';

type TierInput = Pick<InstanceConfig, 'environment' | 'tiers' | 'production'>;

const FILE: TierPolicyOptions = {
  allowProductionElevated: false,
  readOnly: false,
  configSource: 'file',
};
const ENV: TierPolicyOptions = { ...FILE, configSource: 'env' };

function input(partial: Partial<TierInput> = {}): TierInput {
  return { environment: 'development', tiers: [], production: { allowTiers: [] }, ...partial };
}

function caught(fn: () => void): SnError {
  try {
    fn();
  } catch (err) {
    if (err instanceof SnError) return err;
    throw err;
  }
  throw new Error('expected an SnError');
}

describe('production rules', () => {
  it('labels production instances in capitals', () => {
    expect(productionLabel('prod')).toBe('PRODUCTION instance prod');
    expect(isProduction('production')).toBe(true);
    expect(isProduction('test')).toBe(false);
  });

  it('never blocks outside production', () => {
    expect(
      productionBlock('elevated', {
        environment: 'test',
        allowTiers: [],
        allowProductionElevated: false,
      }),
    ).toBeUndefined();
  });

  it('needs allowTiers, and the flag for code-running tiers', () => {
    const base = { environment: 'production' as const, allowProductionElevated: false };
    expect(productionBlock('write', { ...base, allowTiers: [] })).toBe('not_in_allow_tiers');
    expect(productionBlock('write', { ...base, allowTiers: ['write'] })).toBeUndefined();
    for (const tier of ['elevated', 'ai', 'atf'] as const) {
      expect(productionBlock(tier, { ...base, allowTiers: [tier] })).toBe('needs_flag');
      expect(
        productionBlock(tier, { ...base, allowTiers: [tier], allowProductionElevated: true }),
      ).toBeUndefined();
    }
    expect(productionBlock('cmdb_write', { ...base, allowTiers: ['cmdb_write'] })).toBeUndefined();
  });
});

describe('resolveTierState', () => {
  it('has read only by default', () => {
    const s = resolveTierState('dev', input(), FILE);
    expect(s.active).toEqual(['read']);
    expect(s.production).toBe(false);
    expect(Object.keys(s.blocked).sort()).toEqual([...OPT_IN_TIERS].sort());
    expect(s.blocked.write).toEqual({
      code: 'TIER_DISABLED',
      reason: 'not_enabled',
      message: 'Tier "write" is disabled on instance dev.',
      hint: 'Add "write" to instances.dev.tiers in the config file and restart the server.',
    });
  });

  it('activates opted-in tiers independently, in SPEC order', () => {
    const s = resolveTierState('dev', input({ tiers: ['elevated', 'atf'] }), FILE);
    expect(s.active).toEqual(['read', 'elevated', 'atf']);
    expect(isTierActive(s, 'write')).toBe(false);
    expect(isTierActive(s, 'elevated')).toBe(true);
  });

  it('read-only mode blocks everything and says why', () => {
    const s = resolveTierState('dev', input({ tiers: ['write'] }), { ...FILE, readOnly: true });
    expect(s.active).toEqual(['read']);
    expect(s.blocked.write?.reason).toBe('read_only_mode');
    expect(s.blocked.write?.message).toContain('SWITCHBOARD_READ_ONLY');
  });

  it('production: not in tiers names both config keys', () => {
    const s = resolveTierState('prod', input({ environment: 'production' }), FILE);
    expect(s.production).toBe(true);
    expect(s.blocked.write?.message).toBe('Tier "write" is disabled on PRODUCTION instance prod.');
    expect(s.blocked.write?.hint).toContain('instances.prod.tiers');
    expect(s.blocked.write?.hint).toContain('instances.prod.production.allowTiers');
  });

  it('production: in tiers but not allowTiers is PRODUCTION_BLOCKED', () => {
    const s = resolveTierState(
      'prod',
      input({ environment: 'production', tiers: ['write'] }),
      FILE,
    );
    expect(s.blocked.write).toMatchObject({
      code: 'PRODUCTION_BLOCKED',
      reason: 'production_not_allowed',
    });
    expect(s.blocked.write?.hint).toContain('instances.prod.production.allowTiers');
  });

  it('production: elevated needs the flag', () => {
    const cfg = input({
      environment: 'production',
      tiers: ['elevated', 'write'],
      production: { allowTiers: ['elevated', 'write'] },
    });
    const without = resolveTierState('prod', cfg, FILE);
    expect(without.active).toEqual(['read', 'write']);
    expect(without.blocked.elevated?.reason).toBe('production_needs_flag');
    expect(without.blocked.elevated?.message).toContain(ALLOW_PRODUCTION_ELEVATED_FLAG);
    const withFlag = resolveTierState('prod', cfg, { ...FILE, allowProductionElevated: true });
    expect(withFlag.active).toEqual(['read', 'write', 'elevated']);
  });

  it('env mode hints name the environment variables', () => {
    const dev = resolveTierState('default', input(), ENV);
    expect(dev.blocked.write?.hint).toBe('Add write to SWITCHBOARD_TIERS and restart the server.');
    const prod = resolveTierState('default', input({ environment: 'production' }), ENV);
    expect(prod.blocked.write?.hint).toContain('SN_ENVIRONMENT');
    const prodListed = resolveTierState(
      'default',
      input({ environment: 'production', tiers: ['write'] }),
      ENV,
    );
    expect(prodListed.blocked.write?.code).toBe('PRODUCTION_BLOCKED');
    expect(prodListed.blocked.write?.hint).toContain('Env mode cannot allow tiers on production');
  });

  it('resolveAllTierStates keys every alias', () => {
    const all = resolveAllTierStates({ b: input({ tiers: ['write'] }), a: input() }, FILE);
    expect(Object.keys(all)).toEqual(['a', 'b']);
    expect(all['b']?.active).toEqual(['read', 'write']);
  });
});

describe('assertTiers', () => {
  const s = resolveTierState('dev', input({ tiers: ['atf'] }), FILE);

  it('passes when every tier is active (read is implicit)', () => {
    expect(() => assertTiers(s, ['read', 'atf'])).not.toThrow();
    expect(() => assertTiers(s, [])).not.toThrow();
  });

  it('throws the first blocked tier as a tool error', () => {
    const err = caught(() => assertTiers(s, ['atf', 'elevated', 'write']));
    expect(err.code).toBe('TIER_DISABLED');
    expect(err.toPayload()).toEqual({
      code: 'TIER_DISABLED',
      message: 'Tier "elevated" is disabled on instance dev.',
      hint: 'Add "elevated" to instances.dev.tiers in the config file and restart the server.',
      tier: 'elevated',
      instance: 'dev',
      reason: 'not_enabled',
    });
  });
});
