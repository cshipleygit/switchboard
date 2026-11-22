/**
 * Production safety rules (SPEC §5.2).
 *
 * On a production instance a non-read tier is active only when it is listed in both `tiers`
 * and `production.allowTiers`. The code-running tiers (`elevated`, `ai`, `atf`) also need the
 * operator to start the server with `--allow-production-elevated`. Every non-read call on
 * production needs confirmation (see `confirm.ts`).
 */
import type { Environment, OptInTier } from '../config/schema.js';

/** The server flag that unlocks the code-running tiers on production instances. */
export const ALLOW_PRODUCTION_ELEVATED_FLAG = '--allow-production-elevated';

/** Tiers that additionally need {@link ALLOW_PRODUCTION_ELEVATED_FLAG} on production. */
export const FLAG_GATED_TIERS: readonly OptInTier[] = ['ai', 'atf', 'elevated'];

export function isProduction(environment: Environment): boolean {
  return environment === 'production';
}

/** The fixed wording used in production errors and confirmation prompts (SPEC §5.2 item 4). */
export function productionLabel(alias: string): string {
  return `PRODUCTION instance ${alias}`;
}

/** Why the production rules hold a tier back, if they do. */
export type ProductionBlock = 'not_in_allow_tiers' | 'needs_flag';

export interface ProductionRuleInput {
  readonly environment: Environment;
  readonly allowTiers: readonly OptInTier[];
  readonly allowProductionElevated: boolean;
}

/**
 * Applies the production rules to a tier that is already enabled in `tiers`.
 * Returns undefined when the tier may be used.
 */
export function productionBlock(
  tier: OptInTier,
  input: ProductionRuleInput,
): ProductionBlock | undefined {
  if (!isProduction(input.environment)) return undefined;
  if (!input.allowTiers.includes(tier)) return 'not_in_allow_tiers';
  if (FLAG_GATED_TIERS.includes(tier) && !input.allowProductionElevated) return 'needs_flag';
  return undefined;
}
