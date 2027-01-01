import {
  agentsAsSkills,
  commandsAsSkills,
  emptyResult,
  notDeployed,
  selectedSkills,
  skillFiles,
} from './common.js';
import type { Target } from '../manifest.js';
import type { PackageContent } from '../package.js';
import type { Adapter, AdapterContext, AdapterResult } from './types.js';
import { t } from '../i18n.js';

/**
 * What reaches an assistant that only reads skills: its skills, and the agents and commands turned
 * into skills. Everything else is reported, with the reason.
 */
export function deploySkillsOnly(
  content: PackageContent,
  ctx: AdapterContext,
  target: Target,
  dir: string,
  reason: string,
): AdapterResult {
  const r = emptyResult();
  r.files.push(...skillFiles(selectedSkills(content, ctx), dir, target));
  for (const converted of [agentsAsSkills(content, target, dir), commandsAsSkills(content, target, dir)]) {
    r.files.push(...converted.files);
    r.diagnostics.push(...converted.diagnostics);
  }
  for (const i of content.instructions)
    r.diagnostics.push(notDeployed('INSTRUCTION_TARGET_UNSUPPORTED', 'instruction', i, target, reason));
  for (const h of content.hooks)
    r.diagnostics.push(notDeployed('HOOK_TARGET_UNSUPPORTED', 'hook', h, target, reason));
  for (const m of content.mcp)
    r.diagnostics.push(notDeployed('MCP_TARGET_UNSUPPORTED', 'mcp', m, target, reason));
  return r;
}

/**
 * Every assistant without an adapter of its own that reads the shared folder of the Agent Skills
 * specification, `.agents/skills/` in a project and `~/.agents/skills/` for the user: Windsurf, Kiro,
 * Zed, Goose, Cline, Roo Code, Kilo Code, Warp… (their documentation or their code, 1 January 2027).
 * `agent-skills` is the OpenAPM name of this target. Each of them has its own files for hooks and MCP
 * servers, so these are never written.
 */
export const agentSkillsAdapter: Adapter = (content, ctx) =>
  deploySkillsOnly(
    content,
    ctx,
    'agent-skills',
    '.agents/skills',
    t('every assistant has its own place for it, only the folder of the skills is shared'),
  );
