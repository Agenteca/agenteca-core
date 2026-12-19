import { withFrontmatter } from '../yaml.js';
import {
  applyToGlobs,
  claudeFormHookEntries,
  claudeFormMcp,
  deployableMcp,
  emptyResult,
  markdownAgent,
  markdownCommand,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';

/**
 * CodeBuddy Code (Tencent). Paths checked in the official documentation (19 December 2026): skills
 * `.codebuddy/skills/`, subagents `.codebuddy/agents/*.md`, commands `.codebuddy/commands/*.md`,
 * rules `.codebuddy/rules/*.md` (`alwaysApply`, `paths`), hooks (Claude Code form) in
 * `.codebuddy/settings.json`, MCP servers in `.mcp.json` (project) or `~/.codebuddy/.mcp.json`
 * (user). In user scope, `~/.codebuddy/`.
 */
export const codebuddyAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.codebuddy';
  r.files.push(...skillFiles(selectedSkills(content, ctx), `${base}/skills`, 'codebuddy'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'codebuddy', `${base}/agents`, 'csv');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }
  for (const p of content.prompts) {
    r.files.push(
      markdownCommand(p, 'codebuddy', `${base}/commands`, ['description', 'argument-hint', 'allowed-tools']),
    );
  }

  for (const i of content.instructions) {
    const globs = applyToGlobs(i);
    const out: Record<string, unknown> = globs.length > 0 ? { alwaysApply: false, paths: globs } : {};
    r.files.push({
      path: `${base}/rules/${i.name}.md`,
      bytes: text(withFrontmatter(out, i.body)),
      primitive: 'instruction',
      target: 'codebuddy',
    });
  }

  const th = translateHooks(content.hooks, 'codebuddy', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${base}/settings.json`,
      format: 'json',
      kind: 'hooks',
      target: 'codebuddy',
      entries: claudeFormHookEntries(th.hooks),
    });
  }

  const mcp = deployableMcp(content.mcp, 'codebuddy');
  r.diagnostics.push(...mcp.diagnostics);
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    // Same entry as Claude Code's: a project that uses both shares it.
    r.merges.push({
      path: ctx.scope === 'user' ? `${base}/.mcp.json` : '.mcp.json',
      format: 'json',
      kind: 'mcp',
      target: 'codebuddy',
      entries: mcp.servers.map((m) => ({
        type: 'key' as const,
        keyPath: ['mcpServers', m.name],
        value: claudeFormMcp(m),
      })),
    });
  }
  return r;
};
