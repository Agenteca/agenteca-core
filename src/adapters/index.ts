import { existsSync } from 'node:fs';
import path from 'node:path';
import type { Target } from '../manifest.js';
import { claudeAdapter } from './claude.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { opencodeAdapter } from './opencode.js';
import type { Adapter, Scope } from './types.js';

export * from './types.js';

export const ADAPTERS: Record<Target, Adapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  copilot: copilotAdapter,
  cursor: cursorAdapter,
  opencode: opencodeAdapter,
};

/** Detection signals of the targets (OpenAPM target matrix, spec §8.4). */
const PROJECT_SIGNALS: Record<Target, string[]> = {
  claude: ['.claude', 'CLAUDE.md'],
  codex: ['.codex'],
  copilot: [
    '.github/copilot-instructions.md',
    '.github/instructions',
    '.github/agents',
    '.github/prompts',
    '.github/hooks',
  ],
  cursor: ['.cursor', '.cursorrules'],
  opencode: ['.opencode', 'opencode.json', 'opencode.jsonc'],
};

const USER_SIGNALS: Record<Target, string[]> = {
  claude: ['.claude'],
  codex: ['.codex'],
  copilot: ['.copilot'],
  cursor: ['.cursor'],
  opencode: ['.config/opencode'],
};

/** Detects the targets present in a project (or in the home folder). */
export function detectTargets(root: string, scope: Scope): Target[] {
  const signals = scope === 'user' ? USER_SIGNALS : PROJECT_SIGNALS;
  return (Object.keys(signals) as Target[]).filter((t) =>
    signals[t].some((s) => existsSync(path.join(root, s))),
  );
}
