import * as z from 'zod/v4';
import type { OptInTier } from '../../config/schema.js';
import { ALLOW_PRODUCTION_ELEVATED_FLAG } from '../../permissions/production.js';
import { ROLE_UNKNOWN_DETAIL } from '../../permissions/roles.js';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import type { InstanceRuntime } from '../../server/runtime.js';
import { identityWarning, selectedInstances } from './common.js';

function roleSummary(instance: InstanceRuntime): Record<string, unknown> {
  const state = instance.roles;
  return state.status === 'known'
    ? { status: 'known', count: state.roles.size }
    : { status: 'unknown', reason: state.reason, detail: ROLE_UNKNOWN_DETAIL[state.reason] };
}

export const permissionsDescribe = defineTool({
  name: 'permissions_describe',
  title: 'Describe permissions',
  description:
    "Explains what this server may do on each instance: active and blocked permission tiers (with how to enable them), production rules, active profiles, whether the identity's roles were read at startup, and which tools are hidden and why. No network calls. Use it when a tool is missing or a call returns TIER_DISABLED or PRODUCTION_BLOCKED.",
  group: 'meta',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput.describe(
      'Only describe this instance alias. Omit to describe all instances.',
    ),
  }),
  handler: (args, ctx) => {
    const { runtime } = ctx;
    const instances = selectedInstances(runtime.instances, args.instance, (a) =>
      runtime.instance(a),
    );
    return Promise.resolve({
      profiles: [...runtime.profiles],
      readOnly: runtime.readOnly,
      roleFilter: runtime.config.roleFilter,
      instances: instances.map((i) => {
        const warning = identityWarning(i);
        const blocked = Object.entries(i.tierState.blocked).map(([tier, block]) => ({
          tier: tier as OptInTier,
          code: block.code,
          reason: block.reason,
          message: block.message,
          hint: block.hint,
        }));
        return {
          alias: i.alias,
          environment: i.environment,
          production: i.production,
          identity: i.identity,
          ...(warning === undefined ? {} : { warning }),
          tiers: { active: [...i.tierState.active], blocked },
          ...(i.production
            ? {
                productionRules: {
                  allowTiers: [...i.config.production.allowTiers],
                  allowProductionElevated: runtime.allowProductionElevated,
                  flag: ALLOW_PRODUCTION_ELEVATED_FLAG,
                  everyWriteNeedsConfirmation: true,
                },
              }
            : {}),
          roles: roleSummary(i),
        };
      }),
      hiddenTools: runtime.hiddenTools.map((h) => ({
        name: h.name,
        reason: h.reason,
        detail: h.detail,
        ...(h.requiredRoles === undefined ? {} : { requiredRoles: [...h.requiredRoles] }),
      })),
    });
  },
});
