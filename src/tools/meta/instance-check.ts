import * as z from 'zod/v4';
import { defineTool, instanceInput } from '../../server/define-tool.js';
import { readCurrentUser, readUserRoles } from '../../sn/identity.js';
import { identityWarning } from './common.js';

export const instanceCheck = defineTool({
  name: 'instance_check',
  title: 'Check instance connection',
  description:
    "Checks one instance live: confirms switchboard can reach it and sign in, and reports the signed-in user (user name, sys_id), that identity's roles and the round-trip time. Read-only. Use it when calls fail with AUTH_FAILED, AUTH_REQUIRED or SN_UNAVAILABLE, or to see which roles ServiceNow applies.",
  group: 'meta',
  tier: 'read',
  inputSchema: z.object({ instance: instanceInput }),
  handler: async (_args, ctx) => {
    const { instance } = ctx;
    const client = await instance.client();
    const started = Date.now();
    const user = await readCurrentUser(client);
    const roundTripMs = Date.now() - started;
    const { roles, truncated } = await readUserRoles(client, user.sysId);
    const warning = identityWarning(instance);
    return {
      instance: instance.alias,
      environment: instance.environment,
      identity: instance.identity,
      user: { sysId: user.sysId, userName: user.userName, name: user.name },
      roles: [...roles],
      roleCount: roles.length,
      rolesTruncated: truncated,
      roundTripMs,
      ...(warning === undefined ? {} : { warning }),
    };
  },
});
