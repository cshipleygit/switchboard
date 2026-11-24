/**
 * Opens the system browser for `switchboard login` (SPEC §4.3 step 3) and `switchboard runner`
 * (§13, §12.1). These are the only places switchboard starts another process. The `open`
 * package passes the URL as one argument (`execFile`, no shell; on Windows a base64-encoded
 * PowerShell `Start` with the URL quoted). As a second guard only URLs made of quote-free,
 * space-free characters are handed over.
 */
import open, { apps } from 'open';
import { isBrowserSafeUrl } from '../auth/oauth-user-pkce.js';

export type NamedBrowser = 'chrome' | 'edge' | 'firefox';

/** Each browser's own "open in a new window" argument. */
const NEW_WINDOW: Readonly<Record<NamedBrowser, string>> = {
  chrome: '--new-window',
  edge: '--new-window',
  firefox: '-new-window',
};

/** Opens `url` in the default browser, or with `browser` in a new window of that browser. */
export async function openSystemBrowser(url: string, browser?: NamedBrowser): Promise<void> {
  if (!isBrowserSafeUrl(url)) throw new Error('refusing to open an unexpected URL');
  if (browser === undefined) {
    await open(url);
    return;
  }
  await open(url, { app: { name: apps[browser], arguments: [NEW_WINDOW[browser]] } });
}
