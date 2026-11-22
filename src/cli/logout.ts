/**
 * `switchboard logout <alias>` (SPEC §4.3 step 5): deletes the alias's stored refresh token and
 * revokes it on the instance first (`oauth_revoke_token.do`, t_RevokeOAuthToken) unless
 * `--no-revoke` is given.
 */
import { logout } from '../auth/oauth-user-pkce.js';
import type { Logger } from '../logging/logger.js';
import { authContextFor, loadInstance, type CliEnvironment, type ConfigFlags } from './instance.js';
import type { CliIo } from './io.js';

export interface LogoutFlags extends ConfigFlags {
  /** False with `--no-revoke`. */
  readonly revoke: boolean;
}

export interface LogoutDeps extends CliEnvironment {
  readonly io: CliIo;
  readonly logger: Logger;
}

export async function runLogout(
  alias: string,
  flags: LogoutFlags,
  deps: LogoutDeps,
): Promise<number> {
  const li = await loadInstance(alias, flags, deps);
  const result = await logout(authContextFor(li, deps.logger, deps.dispatcher), {
    revoke: flags.revoke,
  });
  const where = li.store.kind === 'keychain' ? 'the OS keychain' : 'credentials.json';
  if (!result.removed) {
    deps.io.out(`No stored sign-in for ${alias} in ${where}; nothing to do.\n`);
    return 0;
  }
  switch (result.revoked) {
    case 'yes':
      deps.io.out(
        `Signed out of ${alias}: the refresh token was revoked on the instance and removed from ${where}.\n`,
      );
      return 0;
    case 'failed':
      deps.io.out(`Removed the stored sign-in for ${alias} from ${where}.\n`);
      deps.io.err(
        'Revoking it on the instance failed, so it stays valid until it expires (Refresh Token ' +
          'Lifespan). An admin can revoke it under System OAuth > Manage Tokens.\n',
      );
      return 1;
    case 'skipped':
      deps.io.out(
        `Removed the stored sign-in for ${alias} from ${where} (not revoked on the instance).\n`,
      );
      return 0;
  }
}
