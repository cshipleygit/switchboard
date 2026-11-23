import { claudeCode } from './claude-code.js';
import { claudeDesktop } from './claude-desktop.js';
import { cursor } from './cursor.js';
import type { ClientDef } from './types.js';
import { vscode } from './vscode.js';

/** Wizard order: VS Code first (the owner's team uses Copilot), then the others. */
export const CLIENTS: readonly ClientDef[] = [vscode, claudeDesktop, claudeCode, cursor];

export type {
  ClientContext,
  ClientDef,
  ClientId,
  ClientTarget,
  EntrySpec,
  Scope,
} from './types.js';
export { SERVER_NAME } from './types.js';
export { COPILOT_TOOL_LIMIT } from './vscode.js';
