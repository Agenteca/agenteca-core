import { emptyResult, notDeployed, selectedSkills, skillFiles } from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * DeepSeek Harness (`dsh`, DeepSeek AI). A developer preview whose documentation (19 December 2026)
 * only describes where skills are read: `.agents/skills/` or `.dsh/skills/` in a project. Everything
 * else is configured through its plugins: reported, not deployed. DeepSeek models also run in Claude
 * Code, OpenCode, Qoder and CodeBuddy, which are targets of their own.
 */
export const deepseekAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const skillsDir = ctx.legacySkillPaths ? '.dsh/skills' : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'deepseek'));

  const reason = t('{0} only documents skills for now (developer preview)', ['DeepSeek Harness']);
  for (const a of content.agents)
    r.diagnostics.push(notDeployed('AGENT_TARGET_UNSUPPORTED', 'agent', a, 'deepseek', reason));
  for (const p of content.prompts) {
    r.diagnostics.push(notDeployed('COMMAND_TARGET_UNSUPPORTED', 'command', p, 'deepseek', reason));
  }
  for (const i of content.instructions) {
    r.diagnostics.push(notDeployed('INSTRUCTION_TARGET_UNSUPPORTED', 'instruction', i, 'deepseek', reason));
  }
  for (const h of content.hooks)
    r.diagnostics.push(notDeployed('HOOK_TARGET_UNSUPPORTED', 'hook', h, 'deepseek', reason));
  for (const m of content.mcp)
    r.diagnostics.push(notDeployed('MCP_TARGET_UNSUPPORTED', 'mcp', m, 'deepseek', reason));
  return r;
};
