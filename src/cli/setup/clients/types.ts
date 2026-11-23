/**
 * MCP client targets for the setup wizard (SPEC §13.1 step 4). A client has one or more targets:
 * a config file, the top-level key that holds its servers, and the shape of one server entry.
 * Locations and keys come from each client's official documentation (see PLAN.md, M22 facts).
 */
import { posix, win32 } from 'node:path';
import type { PathContext } from '../../../config/paths.js';

export type ClientId = 'claude-desktop' | 'claude-code' | 'cursor' | 'vscode';
export type Scope = 'project' | 'user';

/** The name every client config uses for the switchboard server. */
export const SERVER_NAME = 'switchboard';

export interface ClientContext {
  /** The project folder, for project-scope files. */
  readonly cwd: string;
  readonly pathContext: PathContext;
}

export interface EntrySpec {
  readonly profile: string;
  /** The config file the server should read (`SWITCHBOARD_CONFIG`). */
  readonly configPath: string;
  readonly platform: NodeJS.Platform;
}

export interface ClientTarget {
  /** Unique within a client, e.g. `copilot-user`. */
  readonly id: string;
  readonly label: string;
  readonly scope: Scope;
  readonly path: string;
  /** The top-level object that maps server names to entries. */
  readonly key: 'mcpServers' | 'servers';
  /** Builds the server entry for this target. */
  entry(spec: EntrySpec): Record<string, unknown>;
  /** Short notes shown with the preview (deprecations, how the client reads the file). */
  readonly notes: readonly string[];
}

export interface ClientDef {
  readonly id: ClientId;
  readonly label: string;
  targets(ctx: ClientContext): readonly ClientTarget[];
}

export const PACKAGE_NAME = '@cshipleygit/switchboard-mcp';

/** The stdio entry every client shares: no secrets, only the config path (SPEC §13.1 step 5). */
export function baseEntry(spec: EntrySpec): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  return {
    command: 'npx',
    args: ['-y', PACKAGE_NAME, 'serve', '--profile', spec.profile],
    env: { SWITCHBOARD_CONFIG: spec.configPath },
  };
}

/** Joins with the platform's separator, so Windows tests on POSIX (and back) get right paths. */
export function joinFor(platform: NodeJS.Platform, ...parts: string[]): string {
  return platform === 'win32' ? win32.join(...parts) : posix.join(...parts);
}
