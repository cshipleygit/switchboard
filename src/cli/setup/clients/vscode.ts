/**
 * VS Code with GitHub Copilot (first-class target). VS Code's docs (checked 2026-11-22) describe
 * two harnesses with different files:
 *
 * - Copilot harness (current): `mcpServers` in a workspace-root `.mcp.json`, or the Copilot user
 *   file `mcp-config.json` in `~/.copilot` (`COPILOT_HOME` replaces that folder).
 * - Local harness (deprecated, removal announced for February 2027): `servers` in
 *   `.vscode/mcp.json`, or the editor's profile `mcp.json` (opened by "MCP: Open User Configuration").
 *
 * The wizard offers both; the Local targets carry a deprecation note.
 */
import { baseEntry, joinFor, type ClientDef, type ClientTarget, type EntrySpec } from './types.js';

/** Copilot limits one chat request to this many tools (VS Code docs, "Use tools with agents"). */
export const COPILOT_TOOL_LIMIT = 128;

const LOCAL_NOTE =
  'The Local harness is deprecated and VS Code plans to remove it in February 2027. Prefer the Copilot harness.';

const copilotEntry = (spec: EntrySpec): Record<string, unknown> => ({
  type: 'stdio',
  ...baseEntry(spec),
  tools: ['*'],
});
const localEntry = (spec: EntrySpec): Record<string, unknown> => ({
  type: 'stdio',
  ...baseEntry(spec),
});

export const vscode: ClientDef = {
  id: 'vscode',
  label: 'VS Code (GitHub Copilot)',
  targets: ({ cwd, pathContext: p }): readonly ClientTarget[] => {
    const copilotHome = p.env['COPILOT_HOME'];
    const copilotDir =
      copilotHome !== undefined && copilotHome !== ''
        ? copilotHome
        : joinFor(p.platform, p.homedir, '.copilot');
    const profileDir =
      p.platform === 'win32'
        ? joinFor(
            p.platform,
            p.env['APPDATA'] ?? joinFor(p.platform, p.homedir, 'AppData', 'Roaming'),
            'Code',
            'User',
          )
        : p.platform === 'darwin'
          ? joinFor(p.platform, p.homedir, 'Library', 'Application Support', 'Code', 'User')
          : joinFor(p.platform, p.homedir, '.config', 'Code', 'User');
    return [
      {
        id: 'copilot-project',
        label: 'VS Code, Copilot harness (project, .mcp.json)',
        scope: 'project',
        path: joinFor(p.platform, cwd, '.mcp.json'),
        key: 'mcpServers',
        entry: copilotEntry,
        notes: ['Same file Claude Code uses for project scope; both read the `mcpServers` key.'],
      },
      {
        id: 'copilot-user',
        label: 'VS Code, Copilot harness (user, ~/.copilot/mcp-config.json)',
        scope: 'user',
        path: joinFor(p.platform, copilotDir, 'mcp-config.json'),
        key: 'mcpServers',
        entry: copilotEntry,
        notes: [],
      },
      {
        id: 'local-project',
        label: 'VS Code, Local harness (workspace, .vscode/mcp.json)',
        scope: 'project',
        path: joinFor(p.platform, cwd, '.vscode', 'mcp.json'),
        key: 'servers',
        entry: localEntry,
        notes: [LOCAL_NOTE],
      },
      {
        id: 'local-user',
        label: 'VS Code, Local harness (user profile mcp.json)',
        scope: 'user',
        path: joinFor(p.platform, profileDir, 'mcp.json'),
        key: 'servers',
        entry: localEntry,
        notes: [
          LOCAL_NOTE,
          'This is the default profile\'s file. With another profile, run "MCP: Open User Configuration" and paste the entry there instead.',
        ],
      },
    ];
  },
};
