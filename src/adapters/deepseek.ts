import { deploySkillsOnly } from './agent-skills.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * DeepSeek Harness (`dsh`, DeepSeek AI). A developer preview whose documentation (19 December 2026)
 * only describes where skills are read: `.agents/skills/` or `.dsh/skills/` in a project. Agents and
 * commands are deployed there as skills; everything else is configured through its plugins: reported,
 * not deployed. DeepSeek models also run in Claude
 * Code, OpenCode, Qoder and CodeBuddy, which are targets of their own.
 */
export const deepseekAdapter: Adapter = (content, ctx) =>
  deploySkillsOnly(
    content,
    ctx,
    'deepseek',
    ctx.legacySkillPaths ? '.dsh/skills' : '.agents/skills',
    t('{0} only documents skills for now (developer preview)', ['DeepSeek Harness']),
  );
