/**
 * Claude Code: project `.mcp.json` or user scope in `~/.claude.json` (both `mcpServers`).
 * (The "local" scope lives under a per-project key in `~/.claude.json`; the wizard doesn't write it.)
 */
import { baseEntry, joinFor, type ClientDef, type EntrySpec } from './types.js';

function entry(spec: EntrySpec): Record<string, unknown> {
  const base = baseEntry(spec);
  // Native Windows cannot start `npx` directly; Claude Code's docs wrap it in `cmd /c`.
  return spec.platform === 'win32'
    ? { type: 'stdio', command: 'cmd', args: ['/c', base.command, ...base.args], env: base.env }
    : { type: 'stdio', ...base };
}

export const claudeCode: ClientDef = {
  id: 'claude-code',
  label: 'Claude Code',
  targets: ({ cwd, pathContext: p }) => [
    {
      id: 'code-project',
      label: 'Claude Code (project, .mcp.json)',
      scope: 'project',
      path: joinFor(p.platform, cwd, '.mcp.json'),
      key: 'mcpServers',
      entry,
      notes: [
        'Shared through version control. Claude Code asks each person to approve it on first use.',
      ],
    },
    {
      id: 'code-user',
      label: 'Claude Code (user, ~/.claude.json)',
      scope: 'user',
      path: joinFor(p.platform, p.homedir, '.claude.json'),
      key: 'mcpServers',
      entry,
      notes: ['Available in all your projects. The file also holds other Claude Code state.'],
    },
  ],
};
