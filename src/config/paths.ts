/**
 * OS-specific locations for the config and credentials files (SPEC §3.1, §4.2).
 */
import { homedir } from 'node:os';
import path from 'node:path';

export interface PathContext {
  readonly platform: NodeJS.Platform;
  readonly env: NodeJS.ProcessEnv;
  readonly homedir: string;
}

export function defaultPathContext(): PathContext {
  return { platform: process.platform, env: process.env, homedir: homedir() };
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** The switchboard config directory for the current user. */
export function configDir(ctx: PathContext = defaultPathContext()): string {
  const p = pathApi(ctx.platform);
  if (ctx.platform === 'win32') {
    const appData = ctx.env['APPDATA'];
    const base =
      appData !== undefined && p.isAbsolute(appData)
        ? appData
        : p.join(ctx.homedir, 'AppData', 'Roaming');
    return p.join(base, 'switchboard');
  }
  if (ctx.platform === 'darwin') {
    return p.join(ctx.homedir, 'Library', 'Application Support', 'switchboard');
  }
  const xdg = ctx.env['XDG_CONFIG_HOME'];
  // The XDG spec says relative values are invalid and must be ignored.
  const base = xdg !== undefined && p.isAbsolute(xdg) ? xdg : p.join(ctx.homedir, '.config');
  return p.join(base, 'switchboard');
}

export function defaultConfigPath(ctx: PathContext = defaultPathContext()): string {
  return pathApi(ctx.platform).join(configDir(ctx), 'config.json');
}

export function credentialsPath(ctx: PathContext = defaultPathContext()): string {
  return pathApi(ctx.platform).join(configDir(ctx), 'credentials.json');
}
