import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { identityWarning, selectedInstances } from './common.js';

export const instanceList = defineTool({
  name: 'instance_list',
  title: 'List instances',
  description:
    'Lists the ServiceNow instances this server is configured for: alias, URL, environment, auth mode, identity (shared account or per-user) and enabled permission tiers. No network calls, no secrets. Use it to choose the instance argument for other tools; use instance_check to test a connection.',
  group: 'meta',
  tier: 'read',
  inputSchema: z.object({
    instance: instanceInput.describe('Only list this instance alias. Omit to list all instances.'),
  }),
  handler: (args, ctx) => {
    const { runtime } = ctx;
    const instances = selectedInstances(runtime.instances, args.instance, (a) =>
      runtime.instance(a),
    );
    return Promise.resolve({
      defaultInstance: runtime.defaultInstance,
      readOnly: runtime.readOnly,
      instances: instances.map((i) => {
        const warning = identityWarning(i);
        return {
          alias: i.alias,
          url: i.config.url,
          environment: i.environment,
          production: i.production,
          default: i.alias === runtime.defaultInstance,
          authMode: i.config.auth.mode,
          identity: i.identity,
          tiers: [...i.tierState.active],
          ...(warning === undefined ? {} : { warning }),
        };
      }),
    });
  },
});
