import { stringify as tomlStringify } from 'smol-toml';
import {
  convertVarMap,
  convertVars,
  deployableMcp,
  emptyResult,
  markdownAgent,
  notDeployed,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * Gemini CLI (Google). Paths checked in the official documentation (19 December 2026): skills in
 * `.agents/skills/` (read by Gemini CLI) or `.gemini/skills/`, subagents `.gemini/agents/*.md`,
 * commands in TOML `.gemini/commands/*.toml` (`prompt`, `{{args}}`), hooks (`BeforeTool`… with a
 * timeout in milliseconds) and MCP servers (`mcpServers`, Streamable HTTP under `httpUrl`) in
 * `.gemini/settings.json`. In user scope, `~/.gemini/`. Gemini CLI reads no per-file instructions
 * (only GEMINI.md).
 */
export const geminiAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.gemini';
  const skillsDir = ctx.legacySkillPaths ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'gemini'));

  for (const a of content.agents) {
    const { file, diagnostics } = markdownAgent(a, 'gemini', `${base}/agents`, 'list');
    r.files.push(file);
    r.diagnostics.push(...diagnostics);
  }

  for (const p of content.prompts) {
    const doc: Record<string, unknown> = {};
    if (typeof p.frontmatter?.description === 'string') doc.description = p.frontmatter.description;
    doc.prompt = p.body.trim().replace(/\$ARGUMENTS/g, '{{args}}') + '\n';
    r.files.push({
      path: `${base}/commands/${p.name}.toml`,
      bytes: text(tomlStringify(doc) + '\n'),
      primitive: 'command',
      target: 'gemini',
    });
  }

  for (const i of content.instructions) {
    r.diagnostics.push(
      notDeployed(
        'INSTRUCTION_TARGET_UNSUPPORTED',
        'instruction',
        i,
        'gemini',
        t('{0} reads no per-file instructions, only GEMINI.md', ['Gemini CLI']),
      ),
    );
  }

  const settings = `${base}/settings.json`;
  const th = translateHooks(content.hooks, 'gemini', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: settings,
      format: 'json',
      kind: 'hooks',
      target: 'gemini',
      entries: th.hooks.map((h) => {
        const handler: Record<string, unknown> = { type: 'command', command: h.command };
        // Seconds in the package (Claude Code form), milliseconds in Gemini CLI.
        if (h.timeout !== undefined) handler.timeout = h.timeout * 1000;
        const group: Record<string, unknown> = h.matcher
          ? { matcher: h.matcher, hooks: [handler] }
          : { hooks: [handler] };
        return { type: 'append' as const, keyPath: ['hooks', h.event], value: group };
      }),
    });
  }

  const mcp = deployableMcp(content.mcp, 'gemini');
  r.diagnostics.push(...mcp.diagnostics);
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    r.merges.push({
      path: settings,
      format: 'json',
      kind: 'mcp',
      target: 'gemini',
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
