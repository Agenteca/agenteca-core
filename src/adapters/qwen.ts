import {
  claudeFormHookEntries,
  convertVarMap,
  convertVars,
  deployableMcp,
  emptyResult,
  markdownAgent,
  markdownCommand,
  notDeployed,
  selectedSkills,
  skillFiles,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * Qwen Code (Alibaba). Paths checked in the official documentation (19 December 2026): skills in
 * `.agents/skills/` (read by Qwen Code) or `.qwen/skills/`, subagents `.qwen/agents/*.md`, commands
 * `.qwen/commands/*.md`, hooks (Claude Code form) and MCP servers (`mcpServers`, remote servers under
 * `httpUrl`) in `.qwen/settings.json`. In user scope, `~/.qwen/`. Qwen Code reads no per-file
 * instructions (only QWEN.md or AGENTS.md).
 */
export const qwenAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.qwen';
  const skillsDir = ctx.legacySkillPaths ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'qwen'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'qwen', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }
  for (const p of content.prompts)
    r.files.push(markdownCommand(p, 'qwen', `${base}/commands`, ['description']));
  for (const i of content.instructions) {
    r.diagnostics.push(
      notDeployed(
        'INSTRUCTION_TARGET_UNSUPPORTED',
        'instruction',
        i,
        'qwen',
        t('{0} reads no per-file instructions, only its memory file (QWEN.md or AGENTS.md)', ['Qwen Code']),
      ),
    );
  }

  const settings = `${base}/settings.json`;
  const th = translateHooks(content.hooks, 'qwen', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: settings,
      format: 'json',
      kind: 'hooks',
      target: 'qwen',
      entries: claudeFormHookEntries(th.hooks),
    });
  }

  const mcp = deployableMcp(content.mcp, 'qwen');
  r.diagnostics.push(...mcp.diagnostics);
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    r.merges.push({
      path: settings,
      format: 'json',
      kind: 'mcp',
      target: 'qwen',
      entries: mcp.servers.map((m) => {
        const value: Record<string, unknown> = {};
        if (m.transport === 'stdio') {
          value.command = convertVars(m.command!, 'plain');
          value.args = (m.args ?? []).map((a) => convertVars(a, 'plain'));
          const env = convertVarMap(m.env, 'plain');
          if (env) value.env = env;
        } else {
          // Streamable HTTP under `httpUrl`; `url` is the SSE transport.
          value[m.transport === 'sse' ? 'url' : 'httpUrl'] = convertVars(m.url!, 'plain');
          const headers = convertVarMap(m.headers, 'plain');
          if (headers) value.headers = headers;
        }
        return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
      }),
    });
  }
  return r;
};
