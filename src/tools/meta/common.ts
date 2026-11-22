import type { InstanceRuntime } from '../../server/runtime.js';

/** SPEC §4.4: in shared modes, say whose ACLs apply. */
export function identityWarning(instance: InstanceRuntime): string | undefined {
  if (instance.identity === 'per-user') return undefined;
  return 'Shared identity: ServiceNow ACLs apply to the configured account, not to the person using the assistant.';
}

/** All instances, or only the one named by the `instance` argument. */
export function selectedInstances(
  all: readonly InstanceRuntime[],
  requested: string | undefined,
  resolve: (alias: string) => InstanceRuntime,
): readonly InstanceRuntime[] {
  return requested === undefined ? all : [resolve(requested)];
}
