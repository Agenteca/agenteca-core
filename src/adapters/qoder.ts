import { withFrontmatter } from '../yaml.js';
import {
  applyToGlobs,
  claudeFormHookEntries,
  claudeFormMcp,
  deployableMcp,
  emptyResult,
  markdownAgent,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';

/**
 * Qoder (Alibaba; IDE and CLI share `.qoder`). Paths checked in the official documentation
 * (19 December 2026): skills `.qoder/skills/`, subagents `.qoder/agents/*.md`, commands
 * `.qoder/commands/*.md` (`description` required), rules `.qoder/rules/*.md` (`trigger`), hooks
 * (Claude Code form) in `.qoder/settings.json`, MCP servers in `.mcp.json` (project) or under
 * `mcpServers` in `~/.qoder/settings.json` (user). In user scope, `~/.qoder/`.
 */
export const qoderAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.qoder';
  r.files.push(...skillFiles(selectedSkills(content, ctx), `${base}/skills`, 'qoder'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'qoder', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }

  for (const p of content.prompts) {
    const fm = p.frontmatter ?? {};
    const out: Record<string, unknown> = {
      description: typeof fm.description === 'string' ? fm.description : p.name,
    };
    r.files.push({
      path: `${base}/commands/${p.name}.md`,
      bytes: text(withFrontmatter(out, p.body)),
      primitive: 'command',
      target: 'qoder',
    });
  }

  for (const i of content.instructions) {
    const globs = applyToGlobs(i);
    const out: Record<string, unknown> = {};
    if (typeof i.frontmatter?.description === 'string') out.description = i.frontmatter.description;
    if (globs.length > 0) {
      out.trigger = 'glob';
      out.glob = globs.length === 1 ? globs[0] : globs;
    } else {
      out.trigger = 'always_on';
    }
    r.files.push({
      path: `${base}/rules/${i.name}.md`,
      bytes: text(withFrontmatter(out, i.body)),
      primitive: 'instruction',
      target: 'qoder',
    });
  }

  const th = translateHooks(content.hooks, 'qoder', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${base}/settings.json`,
      format: 'json',
      kind: 'hooks',
      target: 'qoder',
      entries: claudeFormHookEntries(th.hooks),
    });
  }

  const mcp = deployableMcp(content.mcp, 'qoder');
  r.diagnostics.push(...mcp.diagnostics);
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    // Same entry as Claude Code's: a project that uses both shares it.
    r.merges.push({
      path: ctx.scope === 'user' ? `${base}/settings.json` : '.mcp.json',
      format: 'json',
      kind: 'mcp',
      target: 'qoder',
      entries: mcp.servers.map((m) => ({
        type: 'key' as const,
        keyPath: ['mcpServers', m.name],
        value: claudeFormMcp(m),
      })),
    });
  }
  return r;
};
