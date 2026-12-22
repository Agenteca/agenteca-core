import {
  commandsAsSkills,
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
  markdownAgent,
  notDeployed,
  selectedSkills,
  skillFiles,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * Kimi Code (Moonshot AI). Paths checked in the official documentation (19 December 2026): skills
 * in `.agents/skills/` (read by Kimi Code) or `.kimi-code/skills/`, agents `.kimi-code/agents/*.md`,
 * MCP servers under `mcpServers` in `.kimi-code/mcp.json`, hooks only in the user configuration
 * (`[[hooks]]` of `~/.kimi-code/config.toml`). In user scope, `~/.kimi-code/`. Kimi Code has no
 * folder for custom commands (they are deployed as skills) and reads no per-file instructions (only
 * AGENTS.md).
 */
export const kimiAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const base = '.kimi-code';
  const skillsDir = ctx.legacySkillPaths ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'kimi'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'kimi', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }
  // No folder for custom commands: they reach it as skills.
  const commands = commandsAsSkills(content, 'kimi', skillsDir);
  r.files.push(...commands.files);
  r.diagnostics.push(...commands.diagnostics);
  for (const i of content.instructions) {
    r.diagnostics.push(
      notDeployed(
        'INSTRUCTION_TARGET_UNSUPPORTED',
        'instruction',
        i,
        'kimi',
        t('{0} reads no per-file instructions, only AGENTS.md', ['Kimi Code']),
      ),
    );
  }

  if (!user) {
    for (const h of content.hooks) {
      r.diagnostics.push(
        notDeployed(
          'HOOK_PROJECT_SCOPE_UNSUPPORTED',
          'hook',
          h,
          'kimi',
          t('{0} reads hooks only from the user configuration (install with -g)', ['Kimi Code']),
        ),
      );
    }
  } else {
    const th = translateHooks(content.hooks, 'kimi', { supportsMatcher: true });
    r.diagnostics.push(...th.diagnostics);
    r.executables.push(...th.executables);
    if (th.hooks.length > 0) {
      r.merges.push({
        path: `${base}/config.toml`,
        format: 'toml',
        kind: 'hooks',
        target: 'kimi',
        // Exactly the four documented fields: any other one stops Kimi Code from loading its configuration.
        entries: th.hooks.map((h) => {
          const value: Record<string, unknown> = { event: h.event };
          if (h.matcher) value.matcher = h.matcher;
          value.command = h.command;
          if (h.timeout !== undefined) value.timeout = h.timeout;
          return { type: 'append' as const, keyPath: ['hooks'], value };
        }),
      });
    }
  }

  const mcp = deployableMcp(content.mcp, 'kimi');
  r.diagnostics.push(...mcp.diagnostics, ...literalVarsDiagnostics(mcp.servers, 'kimi', 'Kimi Code'));
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    r.merges.push({
      path: `${base}/mcp.json`,
      format: 'json',
      kind: 'mcp',
      target: 'kimi',
      entries: mcp.servers.map((m) => {
        const value: Record<string, unknown> = {};
        if (m.transport === 'stdio') {
          value.command = m.command!;
          value.args = m.args ?? [];
          if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
        } else {
          // An entry with a `url` and no `transport` is Streamable HTTP.
          if (m.transport === 'sse') value.transport = 'sse';
          value.url = m.url!;
          if (m.headers && Object.keys(m.headers).length > 0) value.headers = m.headers;
        }
        return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
      }),
    });
  }
  return r;
};
