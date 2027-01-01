import type { Target } from '../manifest.js';
import { renameWorkflow } from '../package.js';
import { withFrontmatter } from '../yaml.js';
import {
  capabilityDiagnostic,
  convertVarMap,
  convertVars,
  deployableMcp,
  emptyResult,
  selectedSkills,
  skillFiles,
  text,
  toolList,
  translateHooks,
  unparsedFrontmatterDiagnostic,
} from './common.js';
import type { Adapter } from './types.js';

/**
 * Other fields of an agent that Claude Code reads. Those that would widen what it may do (`hooks`,
 * `mcpServers`, `permissionMode`) stay out, as Claude Code itself ignores them in a plugin.
 */
const AGENT_FIELDS = [
  'disallowedTools',
  'skills',
  'maxTurns',
  'effort',
  'omitClaudeMd',
  'memory',
  'background',
  'isolation',
  'color',
];

/** `Read`, `Bash(git log:*, git diff:*)`, `mcp__github__*`: the way Claude Code names its tools. */
const isClaudeToolList = (tools: string[]): boolean =>
  tools
    .join(',')
    .replace(/\([^()]*\)/g, '')
    .split(',')
    .every((name) => /^(\*|[A-Z][A-Za-z]*|mcp__[\w*.-]+)$/.test(name.trim()));

/** They read the MCP servers of a project in the `.mcp.json` of Claude Code. */
const SHARE_MCP_JSON = new Set<Target>(['copilot', 'codebuddy', 'qoder']);

/**
 * Claude Code. Paths checked in the official documentation (10 November 2026):
 * `.claude/{agents,skills,commands,rules,workflows}`, hooks in `.claude/settings.json`,
 * MCP servers in `.mcp.json` (project) or `~/.claude.json` (user).
 */
export const claudeAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const base = '.claude';

  r.files.push(...skillFiles(selectedSkills(content, ctx), `${base}/skills`, 'claude'));

  for (const a of content.agents) {
    if (a.frontmatterError) r.diagnostics.push(unparsedFrontmatterDiagnostic(a, 'claude'));
    const fm = a.frontmatter ?? {};
    const tools = toolList(fm.tools);
    const out: Record<string, unknown> = {
      name: a.name,
      description: typeof fm.description === 'string' ? fm.description : `Agent ${a.name}`,
    };
    if (tools) {
      out.tools = tools.join(', ');
      // Passed as is: exact when written for Claude Code, reported for the names of another product (req-tg-006).
      if (!isClaudeToolList(tools)) r.diagnostics.push(capabilityDiagnostic(a, 'claude', ['tools']));
    }
    if (typeof fm.model === 'string') out.model = fm.model;
    for (const k of AGENT_FIELDS) if (fm[k] !== undefined) out[k] = fm[k];
    r.files.push({
      path: `${base}/agents/${a.name}.md`,
      bytes: text(withFrontmatter(out, a.body)),
      primitive: 'agent',
      target: 'claude',
    });
  }

  for (const p of content.prompts) {
    const fm = p.frontmatter ?? {};
    const out: Record<string, unknown> = {};
    for (const k of ['description', 'argument-hint', 'allowed-tools', 'model']) {
      if (fm[k] !== undefined) out[k] = fm[k];
    }
    r.files.push({
      path: `${base}/commands/${p.name}.md`,
      bytes: text(withFrontmatter(out, p.body)),
      primitive: 'command',
      target: 'claude',
    });
  }

  for (const i of content.instructions) {
    const applyTo = i.frontmatter?.applyTo;
    const paths =
      typeof applyTo === 'string'
        ? applyTo
            .split(',')
            .map((g) => g.trim())
            .filter(Boolean)
        : Array.isArray(applyTo)
          ? applyTo.map(String)
          : [];
    const out: Record<string, unknown> = paths.length > 0 ? { paths } : {};
    r.files.push({
      path: `${base}/rules/${i.name}.md`,
      bytes: text(withFrontmatter(out, i.body)),
      primitive: 'instruction',
      target: 'claude',
    });
  }

  // The texts of a plugin call its workflows `<plugin>:<name>`: they keep that name, which Claude Code
  // takes from the script (checked with version 2.1.310), whatever the file is called.
  const prefix = /^[\w.-]+$/.test(content.name) ? `${content.name}:` : '';
  for (const w of content.workflows)
    r.files.push({
      path: `${base}/workflows/${ctx.packageSlug}-${w.name}.js`,
      bytes: renameWorkflow(w.raw, prefix + w.name),
      primitive: 'workflow',
      target: 'claude',
    });

  const th = translateHooks(content.hooks, 'claude', { supportsMatcher: true, passUnknownEvents: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${base}/settings.json`,
      format: 'json',
      kind: 'hooks',
      target: 'claude',
      entries: th.hooks.map((h) => {
        const handler: Record<string, unknown> = { type: 'command', command: h.command };
        if (h.timeout !== undefined) handler.timeout = h.timeout;
        const group: Record<string, unknown> = h.matcher
          ? { matcher: h.matcher, hooks: [handler] }
          : { hooks: [handler] };
        return { type: 'append' as const, keyPath: ['hooks', h.event], value: group };
      }),
    });
  }

  // `.mcp.json` of a project is also the file of these tools, which do not say that they read `${VAR:-value}`.
  const shared = ctx.scope !== 'user' && ctx.targets?.some((x) => SHARE_MCP_JSON.has(x));
  const mcp = deployableMcp(content.mcp, 'claude', !shared);
  r.diagnostics.push(...mcp.diagnostics);
  r.executables.push(...mcp.executables);
  if (mcp.servers.length > 0) {
    r.merges.push({
      path: ctx.scope === 'user' ? '.claude.json' : '.mcp.json',
      format: 'json',
      kind: 'mcp',
      target: 'claude',
      entries: mcp.servers.map((m) => {
        const value: Record<string, unknown> = {};
        if (m.transport === 'stdio') {
          // `type` is optional for Claude Code; it is written to produce the same entry as apm.
          value.type = 'stdio';
          value.command = convertVars(m.command!, 'plain');
          value.args = (m.args ?? []).map((a) => convertVars(a, 'plain'));
          const env = convertVarMap(m.env, 'plain');
          if (env) value.env = env;
        } else {
          value.type = m.transport === 'sse' ? 'sse' : 'http';
          value.url = convertVars(m.url!, 'plain');
          const headers = convertVarMap(m.headers, 'plain');
          if (headers) value.headers = headers;
        }
        return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
      }),
    });
  }
  return r;
};
