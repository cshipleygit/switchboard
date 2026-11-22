/**
 * Effective permission tiers per instance (SPEC §6.1, §5.2, §3.2 kill switch).
 *
 * `read` is always on. Every other tier is off unless the config opts in, and the production
 * rules can still hold it back. A blocked tier carries the error a tool returns, naming the
 * tier and the setting that would enable it (SPEC §7.7).
 */
import type { Environment, InstanceConfig, OptInTier, Tier } from '../config/schema.js';
import { TIERS } from '../config/schema.js';
import { SnError } from '../sn/errors.js';
import {
  ALLOW_PRODUCTION_ELEVATED_FLAG,
  isProduction,
  productionBlock,
  productionLabel,
} from './production.js';

/** Opt-in tiers, in SPEC order. */
export const OPT_IN_TIERS: readonly OptInTier[] = TIERS.filter((t): t is OptInTier => t !== 'read');

/** Tiers that let a generic table write go somewhere (SPEC §2.5 item 2). `ai` has no tables. */
export const WRITE_CAPABLE_TIERS: readonly OptInTier[] = ['atf', 'cmdb_write', 'elevated', 'write'];

export interface TierPolicyOptions {
  /** The operator started the server with `--allow-production-elevated`. */
  readonly allowProductionElevated: boolean;
  /** `SWITCHBOARD_READ_ONLY` forced every instance to read-only. */
  readonly readOnly: boolean;
  /** Where the instance was configured; only changes the wording of hints. */
  readonly configSource: 'file' | 'env';
}

export type TierBlockReason =
  'read_only_mode' | 'not_enabled' | 'production_not_allowed' | 'production_needs_flag';

export interface TierBlock {
  readonly code: 'TIER_DISABLED' | 'PRODUCTION_BLOCKED';
  readonly reason: TierBlockReason;
  readonly message: string;
  readonly hint: string;
}

export interface InstanceTierState {
  readonly alias: string;
  readonly environment: Environment;
  readonly production: boolean;
  /** Active tiers in SPEC order; always starts with `read`. */
  readonly active: readonly Tier[];
  /** Why each inactive opt-in tier is off. */
  readonly blocked: Readonly<Partial<Record<OptInTier, TierBlock>>>;
}

/** The parts of an instance config the tier rules read. */
export type TierInstanceInput = Pick<InstanceConfig, 'environment' | 'tiers' | 'production'>;

function where(alias: string, production: boolean): string {
  return production ? productionLabel(alias) : `instance ${alias}`;
}

function blockFor(
  tier: OptInTier,
  alias: string,
  instance: TierInstanceInput,
  options: TierPolicyOptions,
): TierBlock | undefined {
  const production = isProduction(instance.environment);
  const on = where(alias, production);
  const env = options.configSource === 'env';

  if (options.readOnly) {
    return {
      code: 'TIER_DISABLED',
      reason: 'read_only_mode',
      message: `Tier "${tier}" is disabled on ${on}: SWITCHBOARD_READ_ONLY is set.`,
      hint: 'An operator must unset SWITCHBOARD_READ_ONLY (or set it to 0) and restart the server.',
    };
  }

  if (!instance.tiers.includes(tier)) {
    let hint = env
      ? `Add ${tier} to SWITCHBOARD_TIERS and restart the server.`
      : `Add "${tier}" to instances.${alias}.tiers in the config file and restart the server.`;
    if (production) {
      hint += env
        ? ' Env mode treats this instance as production (SN_ENVIRONMENT), and production writes need a config file with production.allowTiers.'
        : ` On production it must also be in instances.${alias}.production.allowTiers.`;
    }
    return {
      code: 'TIER_DISABLED',
      reason: 'not_enabled',
      message: `Tier "${tier}" is disabled on ${on}.`,
      hint,
    };
  }

  const prod = productionBlock(tier, {
    environment: instance.environment,
    allowTiers: instance.production.allowTiers,
    allowProductionElevated: options.allowProductionElevated,
  });
  if (prod === 'not_in_allow_tiers') {
    return {
      code: 'PRODUCTION_BLOCKED',
      reason: 'production_not_allowed',
      message: `Tier "${tier}" is blocked on ${on}: it is not in production.allowTiers.`,
      hint: env
        ? 'Env mode cannot allow tiers on production. Set SN_ENVIRONMENT to development or test for a non-production instance, or use a config file with production.allowTiers.'
        : `Add "${tier}" to instances.${alias}.production.allowTiers in the config file and restart the server.`,
    };
  }
  if (prod === 'needs_flag') {
    return {
      code: 'PRODUCTION_BLOCKED',
      reason: 'production_needs_flag',
      message: `Tier "${tier}" is blocked on ${on}: tiers that can run code need the server flag ${ALLOW_PRODUCTION_ELEVATED_FLAG}.`,
      hint: `An operator must restart the server with ${ALLOW_PRODUCTION_ELEVATED_FLAG}. The assistant cannot change this.`,
    };
  }
  return undefined;
}

/** Computes which tiers are active on one instance, and why the others are not. */
export function resolveTierState(
  alias: string,
  instance: TierInstanceInput,
  options: TierPolicyOptions,
): InstanceTierState {
  const active: Tier[] = ['read'];
  const blocked: Partial<Record<OptInTier, TierBlock>> = {};
  for (const tier of OPT_IN_TIERS) {
    const block = blockFor(tier, alias, instance, options);
    if (block === undefined) active.push(tier);
    else blocked[tier] = block;
  }
  return {
    alias,
    environment: instance.environment,
    production: isProduction(instance.environment),
    active,
    blocked,
  };
}

/** Tier states for every configured instance, keyed by alias. */
export function resolveAllTierStates(
  instances: Readonly<Record<string, TierInstanceInput>>,
  options: TierPolicyOptions,
): Record<string, InstanceTierState> {
  const out: Record<string, InstanceTierState> = {};
  for (const alias of Object.keys(instances).sort()) {
    out[alias] = resolveTierState(alias, instances[alias] as TierInstanceInput, options);
  }
  return out;
}

export function isTierActive(state: InstanceTierState, tier: Tier): boolean {
  return state.active.includes(tier);
}

/** The tool error for a blocked tier. */
export function tierError(state: InstanceTierState, tier: OptInTier, block: TierBlock): SnError {
  return new SnError(block.code, block.message, {
    hint: block.hint,
    data: { tier, instance: state.alias, reason: block.reason },
  });
}

/**
 * Throws the error of the first blocked tier among `required` (all must be active; e.g. an
 * ATF step that runs script needs `atf` and `elevated`).
 */
export function assertTiers(state: InstanceTierState, required: readonly Tier[]): void {
  for (const tier of required) {
    if (tier === 'read') continue;
    const block = state.blocked[tier];
    if (block !== undefined) throw tierError(state, tier, block);
  }
}
