/** Claude Desktop: `claude_desktop_config.json`, key `mcpServers`, user scope only. */
import { baseEntry, joinFor, type ClientDef } from './types.js';

export const claudeDesktop: ClientDef = {
  id: 'claude-desktop',
  label: 'Claude Desktop',
  targets: ({ pathContext: p }) => {
    const dir =
      p.platform === 'win32'
        ? joinFor(
            p.platform,
            p.env['APPDATA'] ?? joinFor(p.platform, p.homedir, 'AppData', 'Roaming'),
            'Claude',
          )
        : p.platform === 'darwin'
          ? joinFor(p.platform, p.homedir, 'Library', 'Application Support', 'Claude')
          : joinFor(p.platform, p.homedir, '.config', 'Claude');
    return [
      {
        id: 'desktop-user',
        label: 'Claude Desktop (user config)',
        scope: 'user',
        path: joinFor(p.platform, dir, 'claude_desktop_config.json'),
        key: 'mcpServers',
        entry: (spec) => baseEntry(spec),
        notes: ['Restart Claude Desktop after the file changes.'],
      },
    ];
  },
};
