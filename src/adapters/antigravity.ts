import { withFrontmatter } from '../yaml.js';
import {
  applyToGlobs,
  capabilityDiagnostic,
  claudeFormHookEntries,
  commandsAsSkills,
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
  unparsedFrontmatterDiagnostic,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * Antigravity (Google; App and CLI). Paths checked in the official documentation (19 December 2026):
 * everything under `.agents/` in a project and under `~/.gemini/config/` for the user — subagents
 * `agents/*.md`, rules `rules/*.md` (`trigger`), hooks `hooks.json` (groups named by their hook), MCP
 * servers `mcp_config.json` (`serverUrl`) — and skills in `.agents/skills/` (`~/.agents/skills/` for
 * the user). Workflows are deprecated in favour of skills: commands become skills.
 */
export const antigravityAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const config = user ? '.gemini/config' : '.agents';
  r.files.push(...skillFiles(selectedSkills(content, ctx), '.agents/skills', 'antigravity'));

  for (const a of content.agents) {
    if (a.frontmatterError) r.diagnostics.push(unparsedFrontmatterDiagnostic(a, 'antigravity'));
    const fm = a.frontmatter ?? {};
    const out: Record<string, unknown> = {
      name: a.name,
      description: typeof fm.description === 'string' ? fm.description : `Agent ${a.name}`,
    };
    // A tool name Antigravity does not know can stall the subagent: tool lists are not passed on.
    const dropped: string[] = [];
    if (fm.tools !== undefined) dropped.push('tools');
    if (fm.model !== undefined && fm.model !== 'inherit') dropped.push('model');
    if (dropped.length > 0) r.diagnostics.push(capabilityDiagnostic(a, 'antigravity', dropped));
    r.files.push({
      path: `${config}/agents/${a.name}.md`,
      bytes: text(withFrontmatter(out, a.body)),
      primitive: 'agent',
      target: 'antigravity',
    });
  }

  const commands = commandsAsSkills(content, 'antigravity', '.agents/skills');
  r.files.push(...commands.files);
  r.diagnostics.push(...commands.diagnostics);

  for (const i of content.instructions) {
    const globs = applyToGlobs(i);
    const out: Record<string, unknown> = {};
    if (globs.length > 0) {
      out.trigger = 'glob';
      out.globs = globs.join(',');
    } else {
      out.trigger = 'always_on';
    }
    if (typeof i.frontmatter?.description === 'string') out.description = i.frontmatter.description;
    r.files.push({
      path: `${config}/rules/${i.name}.md`,
      bytes: text(withFrontmatter(out, i.body)),
      primitive: 'instruction',
      target: 'antigravity',
    });
  }

  const th = translateHooks(content.hooks, 'antigravity', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${config}/hooks.json`,
      format: 'json',
      kind: 'hooks',
      target: 'antigravity',
      // hooks.json groups the events under the name of each hook. Only the events of a tool take groups
      // with a matcher: with one anywhere else, Antigravity skips the whole file (checked with agy 1.6.7).
      entries: th.hooks.flatMap((h) =>
        claudeFormHookEntries([h], [`${ctx.packageSlug}-${h.hookName}`], ['SessionStart', 'Stop']),
      ),
    });
  }

  const mcp = deployableMcp(content.mcp, 'antigravity');
  r.diagnostics.push(...mcp.diagnostics);
  const servers = mcp.servers.filter((m) => {
    if (m.transport !== 'sse') return true;
    r.diagnostics.push({
      code: 'MCP_TRANSPORT_UNSUPPORTED',
      message: t('MCP server "{0}" → {1}: the SSE transport is not documented by {2}, server skipped.', [
        m.name,
        'antigravity',
        'Antigravity',
      ]),
    });
    return false;
  });
  if (servers.length === 0) return r;
  r.executables.push(...mcp.executables.filter((e) => servers.some((m) => m.name === e.name)));
  r.diagnostics.push(...literalVarsDiagnostics(servers, 'antigravity', 'Antigravity'));
  r.merges.push({
    path: `${config}/mcp_config.json`,
    format: 'json',
    kind: 'mcp',
    target: 'antigravity',
    entries: servers.map((m) => {
      const value: Record<string, unknown> = {};
      if (m.transport === 'stdio') {
        value.command = m.command!;
        value.args = m.args ?? [];
        if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
      } else {
        value.serverUrl = m.url!;
        if (m.headers && Object.keys(m.headers).length > 0) value.headers = m.headers;
      }
      return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
    }),
  });
  return r;
};
