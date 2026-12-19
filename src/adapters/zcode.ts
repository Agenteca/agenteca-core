import {
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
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
 * ZCode (Zhipu / Z.ai). Paths checked in the official documentation (19 December 2026): skills in
 * `.agents/skills/` (read by ZCode) or `.zcode/skills/`, subagents `.zcode/agents/*.md`, commands
 * `.zcode/commands/*.md`, hooks (`hooks.events`) and MCP servers (`mcp.servers`) in
 * `.zcode/config.json` (project) or `~/.zcode/cli/config.json` (user). ZCode reads no per-file
 * instructions (only AGENTS.md).
 */
export const zcodeAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const base = '.zcode';
  // `.agents/skills` is documented without a scope: the user folder stays ZCode's own.
  const skillsDir = ctx.legacySkillPaths || user ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'zcode'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'zcode', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }
  for (const p of content.prompts) {
    r.files.push(
      markdownCommand(p, 'zcode', `${base}/commands`, ['description', 'argument-hint', 'allowed-tools']),
    );
  }
  for (const i of content.instructions) {
    r.diagnostics.push(
      notDeployed(
        'INSTRUCTION_TARGET_UNSUPPORTED',
        'instruction',
        i,
        'zcode',
        t('{0} reads no per-file instructions, only AGENTS.md', ['ZCode']),
      ),
    );
  }

  const config = user ? `${base}/cli/config.json` : `${base}/config.json`;
  const th = translateHooks(content.hooks, 'zcode', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: config,
      format: 'json',
      kind: 'hooks',
      target: 'zcode',
      entries: th.hooks.map((h) => {
        const handler: Record<string, unknown> = { type: 'command', command: h.command };
        // Seconds in the package (Claude Code form), milliseconds in ZCode.
        if (h.timeout !== undefined) handler.timeoutMs = h.timeout * 1000;
        const group: Record<string, unknown> = h.matcher
          ? { matcher: h.matcher, hooks: [handler] }
          : { hooks: [handler] };
        return { type: 'append' as const, keyPath: ['hooks', 'events', h.event], value: group };
      }),
    });
  }

  const mcp = deployableMcp(content.mcp, 'zcode');
  r.diagnostics.push(...mcp.diagnostics, ...literalVarsDiagnostics(mcp.servers, 'zcode', 'ZCode'));
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    r.merges.push({
      path: config,
      format: 'json',
      kind: 'mcp',
      target: 'zcode',
      entries: mcp.servers.map((m) => {
        const value: Record<string, unknown> = {};
        if (m.transport === 'stdio') {
          value.command = m.command!;
          value.args = m.args ?? [];
          if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
        } else {
          value.type = m.transport === 'sse' ? 'sse' : 'http';
          value.url = m.url!;
          if (m.headers && Object.keys(m.headers).length > 0) value.headers = m.headers;
        }
        return { type: 'key' as const, keyPath: ['mcp', 'servers', m.name], value };
      }),
    });
  }
  return r;
};
