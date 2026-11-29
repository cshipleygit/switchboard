// Copies each node's icon and codex file next to its compiled .js, where n8n looks for them.
import { cpSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

for (const dir of readdirSync('nodes')) {
  for (const file of readdirSync(join('nodes', dir))) {
    if (file.endsWith('.svg') || file.endsWith('.node.json')) {
      cpSync(join('nodes', dir, file), join('dist', 'nodes', dir, file));
    }
  }
}
