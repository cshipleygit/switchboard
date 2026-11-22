import { readFileSync } from 'node:fs';

const PACKAGE_NAME = '@cshipleygit/switchboard-mcp';

/** Finds this package's package.json by walking up from this module (works from dist/ and build/). */
function readVersion(): string {
  let dir = new URL('.', import.meta.url);
  for (let i = 0; i < 5; i++) {
    try {
      const pkg = JSON.parse(readFileSync(new URL('package.json', dir), 'utf8')) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === PACKAGE_NAME && typeof pkg.version === 'string') return pkg.version;
    } catch {
      // Not here; keep walking up.
    }
    dir = new URL('..', dir);
  }
  return '0.0.0-unknown';
}

export const VERSION: string = readVersion();
