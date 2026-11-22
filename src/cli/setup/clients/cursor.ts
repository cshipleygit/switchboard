/** Cursor: project `.cursor/mcp.json` or user `~/.cursor/mcp.json`, key `mcpServers`. */
import { baseEntry, joinFor, type ClientDef } from './types.js';

export const cursor: ClientDef = {
  id: 'cursor',
  label: 'Cursor',
  targets: ({ cwd, pathContext: p }) => [
    {
      id: 'cursor-project',
      label: 'Cursor (project, .cursor/mcp.json)',
      scope: 'project',
      path: joinFor(p.platform, cwd, '.cursor', 'mcp.json'),
      key: 'mcpServers',
      entry: (spec) => ({ type: 'stdio', ...baseEntry(spec) }),
      notes: [],
    },
    {
      id: 'cursor-user',
      label: 'Cursor (user, ~/.cursor/mcp.json)',
      scope: 'user',
      path: joinFor(p.platform, p.homedir, '.cursor', 'mcp.json'),
      key: 'mcpServers',
      entry: (spec) => ({ type: 'stdio', ...baseEntry(spec) }),
      notes: [],
    },
  ],
};
