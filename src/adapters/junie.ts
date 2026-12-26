import {
  applyToGlobs,
  claudeFormHookEntries,
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
  markdownAgent,
  notDeployed,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';
import { withFrontmatter } from '../yaml.js';

/**
 * Junie, the coding agent of JetBrains (IDE plugin and CLI). Paths checked in the official
 * documentation (junie.jetbrains.com, 20 December 2026): skills in `.agents/skills/` (read by Junie)
 * or `.junie/skills/`, subagents `.junie/agents/*.md`, commands `.junie/commands/*.md` (named
 * arguments `$name`, free text with `allowPromptArgument`), rules `.junie/rules/*.md` (read with the
 * root AGENTS.md, applied to every prompt), MCP servers under `mcpServers` in `.junie/mcp/mcp.json`.
 * In user scope, `~/.junie/`; hooks (Claude Code form) only in `~/.junie/config.json`, since Junie
 * ignores the hooks of a project by default.
 */
export const junieAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const base = '.junie';
  // `.agents/skills` in a project; the user folder stays Junie's own.
  const skillsDir = ctx.legacySkillPaths || user ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'junie'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'junie', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }

  // Junie fills named `$name` arguments; the free text of the user is `$prompt`.
  for (const p of content.prompts) {
    const fm = p.frontmatter ?? {};
    const out: Record<string, unknown> = {};
    if (typeof fm.description === 'string') out.description = fm.description;
    const body = p.body.replace(/\$ARGUMENTS\b/g, '$prompt');
    if (body !== p.body) out.allowPromptArgument = true;
    r.files.push({
      path: `${base}/commands/${p.name}.md`,
      bytes: text(withFrontmatter(out, body)),
      primitive: 'command',
      target: 'junie',
    });
  }

  for (const i of content.instructions) {
    if (user) {
      r.diagnostics.push(
        notDeployed(
          'INSTRUCTION_TARGET_UNSUPPORTED',
          'instruction',
          i,
          'junie',
          t('{0} reads no per-file instructions in the user folder, only ~/.junie/AGENTS.md', ['Junie']),
        ),
      );
      continue;
    }
    if (applyToGlobs(i).length > 0) {
      r.diagnostics.push(
        notDeployed(
          'INSTRUCTION_SCOPE_UNSUPPORTED',
          'instruction',
          i,
          'junie',
          t('{0} applies its rules to every prompt and cannot limit one to some files', ['Junie']),
        ),
      );
      continue;
    }
    r.files.push({
      path: `${base}/rules/${i.name}.md`,
      bytes: text(i.body.trimStart()),
      primitive: 'instruction',
      target: 'junie',
    });
  }

  if (!user) {
    for (const h of content.hooks) {
      r.diagnostics.push(
        notDeployed(
          'HOOK_PROJECT_SCOPE_UNSUPPORTED',
          'hook',
          h,
          'junie',
          t('{0} reads hooks only from the user configuration (install with -g)', ['Junie']),
        ),
      );
    }
  } else {
    const th = translateHooks(content.hooks, 'junie', { supportsMatcher: true });
    r.diagnostics.push(...th.diagnostics);
    r.executables.push(...th.executables);
    if (th.hooks.length > 0) {
      r.merges.push({
        path: `${base}/config.json`,
        format: 'json',
        kind: 'hooks',
        target: 'junie',
        entries: claudeFormHookEntries(th.hooks),
      });
    }
  }

  const mcp = deployableMcp(content.mcp, 'junie');
  r.diagnostics.push(...mcp.diagnostics);
  // A server over SSE is left out below.
  r.executables.push(...mcp.executables.filter((e) => e.detail !== 'sse'));
  const servers = mcp.servers.filter((m) => {
    if (m.transport !== 'sse') return true;
    r.diagnostics.push({
      code: 'MCP_TRANSPORT_UNSUPPORTED',
      message: t('MCP server "{0}" → {1}: the SSE transport is not documented by {2}, server skipped.', [
        m.name,
        'junie',
        'Junie',
      ]),
    });
    return false;
  });
  r.diagnostics.push(...literalVarsDiagnostics(servers, 'junie', 'Junie'));
  if (servers.length > 0) {
    r.merges.push({
      path: `${base}/mcp/mcp.json`,
      format: 'json',
      kind: 'mcp',
      target: 'junie',
      entries: servers.map((m) => {
        const value: Record<string, unknown> = {};
        if (m.transport === 'stdio') {
          value.command = m.command!;
          value.args = m.args ?? [];
          if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
        } else {
          // A remote server is a `url`, with no `type`.
          value.url = m.url!;
          if (m.headers && Object.keys(m.headers).length > 0) value.headers = m.headers;
        }
        return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
      }),
    });
  }
  return r;
};
