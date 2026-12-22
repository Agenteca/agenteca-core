import { withFrontmatter } from '../yaml.js';
import {
  agentsAsSkills,
  applyToGlobs,
  claudeFormHookEntries,
  deployableMcp,
  emptyResult,
  literalVarsDiagnostics,
  selectedSkills,
  skillFiles,
  text,
  translateHooks,
} from './common.js';
import type { Adapter } from './types.js';
import { t } from '../i18n.js';

/**
 * TRAE (ByteDance). Paths checked in the official documentation (19 December 2026): skills
 * `.trae/skills/`, commands `.trae/commands/*.md`, project rules `.trae/rules/*.md` (`alwaysApply`,
 * `globs`), user rules `~/.trae/user_rules/`, hooks in `.trae/hooks.json` (`version: 1`), project MCP
 * servers under `mcpServers` in `.trae/mcp.json`. TRAE creates agents only in its interface (they are
 * deployed as skills) and keeps user MCP servers in its own settings.
 */
export const traeAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const base = '.trae';
  r.files.push(...skillFiles(selectedSkills(content, ctx), `${base}/skills`, 'trae'));

  // TRAE creates agents only in its interface: they reach it as skills.
  const agents = agentsAsSkills(content, 'trae', `${base}/skills`);
  r.files.push(...agents.files);
  r.diagnostics.push(...agents.diagnostics);

  for (const p of content.prompts) {
    const out: Record<string, unknown> = { name: p.name };
    if (typeof p.frontmatter?.description === 'string') out.description = p.frontmatter.description;
    r.files.push({
      path: `${base}/commands/${p.name}.md`,
      bytes: text(withFrontmatter(out, p.body)),
      primitive: 'command',
      target: 'trae',
    });
  }

  for (const i of content.instructions) {
    const globs = applyToGlobs(i);
    if (user) {
      if (globs.length > 0) {
        r.diagnostics.push({
          code: 'INSTRUCTION_SCOPE_WIDENED',
          message: t(
            'instruction "{0}" → {1}: {2} applies user rules to every file; "applyTo" is not kept.',
            [i.name, 'trae', 'TRAE'],
          ),
          path: i.sourcePath,
        });
      }
      r.files.push({
        path: `${base}/user_rules/${i.name}.md`,
        bytes: text(i.body.trimStart()),
        primitive: 'instruction',
        target: 'trae',
      });
      continue;
    }
    const out: Record<string, unknown> = {};
    if (typeof i.frontmatter?.description === 'string') out.description = i.frontmatter.description;
    if (globs.length > 0) out.globs = globs.join(',');
    out.alwaysApply = globs.length === 0;
    r.files.push({
      path: `${base}/rules/${i.name}.md`,
      bytes: text(withFrontmatter(out, i.body)),
      primitive: 'instruction',
      target: 'trae',
    });
  }

  const th = translateHooks(content.hooks, 'trae', { supportsMatcher: true });
  r.diagnostics.push(...th.diagnostics);
  r.executables.push(...th.executables);
  if (th.hooks.length > 0) {
    r.merges.push({
      path: `${base}/hooks.json`,
      format: 'json',
      kind: 'hooks',
      target: 'trae',
      entries: [
        { type: 'ensure' as const, keyPath: ['version'], value: 1 },
        ...claudeFormHookEntries(th.hooks),
      ],
    });
  }

  const mcp = deployableMcp(content.mcp, 'trae');
  r.diagnostics.push(...mcp.diagnostics);
  if (mcp.servers.length === 0) return r;
  if (user) {
    for (const m of mcp.servers) {
      r.diagnostics.push({
        code: 'MCP_USER_SCOPE_UNSUPPORTED',
        message: t(
          'MCP server "{0}" → {1}: {2} keeps user MCP servers in its own settings (Settings > MCP); not deployed.',
          [m.name, 'trae', 'TRAE'],
        ),
      });
    }
    return r;
  }
  const servers = mcp.servers.filter((m) => {
    if (m.transport !== 'sse') return true;
    r.diagnostics.push({
      code: 'MCP_TRANSPORT_UNSUPPORTED',
      message: t('MCP server "{0}" → {1}: the SSE transport is not documented by {2}, server skipped.', [
        m.name,
        'trae',
        'TRAE',
      ]),
    });
    return false;
  });
  if (servers.length === 0) return r;
  r.executables.push(...mcp.executables.filter((e) => servers.some((m) => m.name === e.name)));
  r.diagnostics.push(...literalVarsDiagnostics(servers, 'trae', 'TRAE', /^\$\{workspaceFolder\}$/));
  r.diagnostics.push({
    code: 'MCP_PROJECT_SWITCH',
    message: t(
      'MCP servers → {0}: turn on "Enable Project MCP" in the settings of {1} so that it reads {2}.',
      ['trae', 'TRAE', `${base}/mcp.json`],
    ),
  });
  r.merges.push({
    path: `${base}/mcp.json`,
    format: 'json',
    kind: 'mcp',
    target: 'trae',
    entries: servers.map((m) => {
      const value: Record<string, unknown> = {};
      if (m.transport === 'stdio') {
        value.command = m.command!;
        value.args = m.args ?? [];
        if (m.env && Object.keys(m.env).length > 0) value.env = m.env;
      } else {
        value.url = m.url!;
        if (m.headers && Object.keys(m.headers).length > 0) value.headers = m.headers;
      }
      return { type: 'key' as const, keyPath: ['mcpServers', m.name], value };
    }),
  });
  return r;
};
