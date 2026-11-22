/**
 * Credential account names (SPEC §4.2): keychain account / credentials.json key.
 * Same rule as `keychain:<account>` references in the config (config/secrets.ts).
 */
const ACCOUNT = /^[A-Za-z0-9._@:-]{1,128}$/;

export function assertAccount(account: string): void {
  if (!ACCOUNT.test(account)) throw new Error('invalid credential account name');
}

/** The account that holds an instance's refresh token. */
export function refreshAccount(alias: string): string {
  return `${alias}:refresh`;
}
