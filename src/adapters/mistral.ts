import { stringify as tomlStringify } from 'smol-toml';
import {
  capabilityDiagnostic,
  commandsAsSkills,
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
  notDeployed,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
  unparsedFrontmatterDiagnostic,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * Mistral Vibe (Mistral AI; CLI and VS Code extension). Paths checked in the official documentation
 * (19 December 2026): skills in `.agents/skills/` (read by Vibe) or `.vibe/skills/`, agents in TOML
 * `.vibe/agents/*.toml`, hooks `[[hooks]]` in `.vibe/hooks.toml`, MCP servers `[[mcp_servers]]` in
 * `.vibe/config.toml`. In user scope, `~/.vibe/`. Vibe has no commands (a skill can be called with
 * `/name`: commands become skills) and reads no per-file instructions (only AGENTS.md).
 */
export const mistralAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.vibe';
  const skillsDir = ctx.legacySkillPaths ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'mistral'));

  for (const a of content.agents) {
    if (a.frontmatterError) r.diagnostics.push(unparsedFrontmatterDiagnostic(a, 'mistral'));
    const fm = a.frontmatter ?? {};
    const dropped: string[] = [];
    if (fm.tools !== undefined) dropped.push('tools');
    if (fm.model !== undefined && fm.model !== 'inherit') dropped.push('model');
    if (dropped.length > 0) r.diagnostics.push(capabilityDiagnostic(a, 'mistral', dropped));
    const doc = {
      agent_type: 'subagent',
      display_name: a.name,
      description: typeof fm.description === 'string' ? fm.description : `Agent ${a.name}`,
      instructions: a.body.trim() + '\n',
    };
    r.files.push({
      path: `${base}/agents/${a.name}.toml`,
      bytes: text(tomlStringify(doc) + '\n'),
      primitive: 'agent',
      target: 'mistral',
    });
  }

  const commands = commandsAsSkills(content, 'mistral', skillsDir);
  r.files.push(...commands.files);
  r.diagnostics.push(...commands.diagnostics);

  for (const i of content.instructions) {
    r.diagnostics.push(
      notDeployed(
        'INSTRUCTION_TARGET_UNSUPPORTED',
        'instruction',
        i,
        'mistral',
        t('{0} reads no per-file instructions, only AGENTS.md', ['Mistral Vibe']),
      ),
    );
  }

  const th = translateHooks(content.hooks, 'mistral', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${base}/hooks.toml`,
      format: 'toml',
      kind: 'hooks',
      target: 'mistral',
      entries: th.hooks.map((h) => {
        const value: Record<string, unknown> = { name: `${ctx.packageSlug}-${h.hookName}`, type: h.event };
        if (h.matcher) value.match = h.matcher;
        value.command = h.command;
        if (h.timeout !== undefined) value.timeout = h.timeout;
        return { type: 'append' as const, keyPath: ['hooks'], value };
      }),
    });
  }

  const mcp = deployableMcp(content.mcp, 'mistral');
  r.diagnostics.push(...mcp.diagnostics);
  const servers = mcp.servers.filter((m) => {
    if (m.transport !== 'sse') return true;
    r.diagnostics.push({
      code: 'MCP_TRANSPORT_UNSUPPORTED',
      message: t('MCP server "{0}" → {1}: the SSE transport is not documented by {2}, server skipped.', [
        m.name,
        'mistral',
        'Mistral Vibe',
      ]),
    });
    return false;
  });
  if (servers.length === 0) return r;
  r.executables.push(...mcp.executables.filter((e) => servers.some((m) => m.name === e.name)));
  r.diagnostics.push(...literalVarsDiagnostics(servers, 'mistral', 'Mistral Vibe'));
  r.merges.push({
    path: `${base}/config.toml`,
    format: 'toml',
    kind: 'mcp',
    target: 'mistral',
    entries: servers.map((m) => {
      const value: Record<string, unknown> = { name: m.name };
      if (m.transport === 'stdio') {
        value.transport = 'stdio';
        value.command = m.command!;
        value.args = m.args ?? [];
        if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
      } else {
        value.transport = 'streamable-http';
        value.url = m.url!;
        if (m.headers && Object.keys(m.headers).length > 0)
          value.auth = { type: 'static', headers: m.headers };
      }
      return { type: 'append' as const, keyPath: ['mcp_servers'], value };
    }),
  });
  return r;
};
