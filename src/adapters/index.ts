import { existsSync } from 'node:fs';
import path from 'node:path';
import type { NamedTarget, Target } from '../manifest.js';
import { agentSkillsAdapter } from './agent-skills.js';
import { antigravityAdapter } from './antigravity.js';
import { claudeAdapter } from './claude.js';
import { codebuddyAdapter } from './codebuddy.js';
import { codexAdapter } from './codex.js';
import { copilotAdapter } from './copilot.js';
import { cursorAdapter } from './cursor.js';
import { deepseekAdapter } from './deepseek.js';
import { geminiAdapter } from './gemini.js';
import { kimiAdapter } from './kimi.js';
import { mistralAdapter } from './mistral.js';
import { opencodeAdapter } from './opencode.js';
import { qoderAdapter } from './qoder.js';
import { qwenAdapter } from './qwen.js';
import { traeAdapter } from './trae.js';
import { zcodeAdapter } from './zcode.js';
import { junieAdapter } from './junie.js';
import type { Adapter, Scope } from './types.js';

export * from './types.js';

export const ADAPTERS: Record<Target, Adapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  copilot: copilotAdapter,
  cursor: cursorAdapter,
  opencode: opencodeAdapter,
  antigravity: antigravityAdapter,
  codebuddy: codebuddyAdapter,
  deepseek: deepseekAdapter,
  gemini: geminiAdapter,
  kimi: kimiAdapter,
  mistral: mistralAdapter,
  qoder: qoderAdapter,
  qwen: qwenAdapter,
  trae: traeAdapter,
  zcode: zcodeAdapter,
  junie: junieAdapter,
  'agent-skills': agentSkillsAdapter,
};

/** Detection signals of the targets (OpenAPM target matrix, spec §8.4). */
const PROJECT_SIGNALS: Record<NamedTarget, string[]> = {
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
  antigravity: ['.agents/rules', '.agents/mcp_config.json', '.agents/hooks.json', '.agent'],
  codebuddy: ['.codebuddy', 'CODEBUDDY.md'],
  deepseek: ['.dsh'],
  gemini: ['.gemini', 'GEMINI.md'],
  junie: ['.junie'],
  kimi: ['.kimi-code'],
  mistral: ['.vibe'],
  qoder: ['.qoder'],
  qwen: ['.qwen', 'QWEN.md'],
  trae: ['.trae'],
  zcode: ['.zcode'],
};

const USER_SIGNALS: Record<NamedTarget, string[]> = {
  claude: ['.claude'],
  codex: ['.codex'],
  copilot: ['.copilot'],
  cursor: ['.cursor'],
  opencode: ['.config/opencode'],
  antigravity: ['.gemini/antigravity-cli', '.gemini/config'],
  codebuddy: ['.codebuddy'],
  deepseek: ['.dsh'],
  gemini: ['.gemini/settings.json'],
  junie: ['.junie'],
  kimi: ['.kimi-code'],
  mistral: ['.vibe'],
  qoder: ['.qoder'],
  qwen: ['.qwen'],
  trae: ['.trae'],
  zcode: ['.zcode'],
};

/**
 * Folders of assistants that have no adapter and read `.agents/skills/`. They only count when no other
 * assistant is recognized: many people have Warp or Zed next to the assistant they really use.
 */
const OTHER_SIGNALS: Record<Scope, string[]> = {
  project: [
    '.augment',
    '.clinerules',
    '.commandcode',
    '.devin',
    '.factory',
    '.kilo',
    '.kilocode',
    '.kiro',
    '.openhands',
    '.pi',
    '.roo',
    '.warp',
    '.windsurf',
    '.zed',
  ],
  user: [
    '.augment',
    '.cline',
    '.codeium/windsurf',
    '.commandcode',
    '.config/devin',
    '.config/goose',
    '.config/kilo',
    '.config/zed',
    '.factory',
    '.kiro',
    '.openhands',
    '.pi',
    '.roo',
    '.warp',
  ],
};

/** Detects the targets present in a project (or in the home folder). */
export function detectTargets(root: string, scope: Scope): Target[] {
  const signals = scope === 'user' ? USER_SIGNALS : PROJECT_SIGNALS;
  const present = (s: string): boolean => existsSync(path.join(root, s));
  const named = (Object.keys(signals) as NamedTarget[]).filter((t) => signals[t].some(present));
  return named.length === 0 && OTHER_SIGNALS[scope].some(present) ? ['agent-skills'] : named;
}
