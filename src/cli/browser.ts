/**
 * Opens the system browser for `switchboard login` (SPEC §4.3 step 3, §12.1). This is the only
 * place switchboard starts another process. The `open` package passes the URL as one argument
 * (`execFile`, no shell; on Windows a base64-encoded PowerShell `Start` with the URL quoted).
 * As a second guard only URLs made of quote-free, space-free characters are handed over.
 */
import open from 'open';
import { isBrowserSafeUrl } from '../auth/oauth-user-pkce.js';

export async function openSystemBrowser(url: string): Promise<void> {
  if (!isBrowserSafeUrl(url)) throw new Error('refusing to open an unexpected URL');
  await open(url);
}
