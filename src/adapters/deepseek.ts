import {
  agentsAsSkills,
  commandsAsSkills,
  emptyResult,
  notDeployed,
  selectedSkills,
  skillFiles,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * DeepSeek Harness (`dsh`, DeepSeek AI). A developer preview whose documentation (19 December 2026)
 * only describes where skills are read: `.agents/skills/` or `.dsh/skills/` in a project. Agents and
 * commands are deployed there as skills; everything else is configured through its plugins: reported,
 * not deployed. DeepSeek models also run in Claude
 * Code, OpenCode, Qoder and CodeBuddy, which are targets of their own.
 */
export const deepseekAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const skillsDir = ctx.legacySkillPaths ? '.dsh/skills' : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'deepseek'));

  // Agents and commands reach it as skills, the only thing it reads.
  for (const converted of [
    agentsAsSkills(content, 'deepseek', skillsDir),
    commandsAsSkills(content, 'deepseek', skillsDir),
  ]) {
    r.files.push(...converted.files);
    r.diagnostics.push(...converted.diagnostics);
  }
  const reason = t('{0} only documents skills for now (developer preview)', ['DeepSeek Harness']);
  for (const i of content.instructions) {
    r.diagnostics.push(notDeployed('INSTRUCTION_TARGET_UNSUPPORTED', 'instruction', i, 'deepseek', reason));
  }
  for (const h of content.hooks)
    r.diagnostics.push(notDeployed('HOOK_TARGET_UNSUPPORTED', 'hook', h, 'deepseek', reason));
  for (const m of content.mcp)
    r.diagnostics.push(notDeployed('MCP_TARGET_UNSUPPORTED', 'mcp', m, 'deepseek', reason));
  return r;
};
