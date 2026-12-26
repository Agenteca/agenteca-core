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
  unparsedFrontmatterDiagnostic,
} from './common.js';
import type { Adapter, MergeOp } from './types.js';
import type { MergedEntryRecord } from '../lockfile.js';
import { t } from '../i18n.js';

/** JSON schema of the OpenCode configuration, set when Agenteca creates the file. */
const CONFIG_SCHEMA = 'https://opencode.ai/config.json';

/**
 * OpenCode (V2 configuration). Skills in `.agents/skills/` (read by OpenCode, shared with Codex,
 * Copilot and Cursor) or `.opencode/skills/`, subagents in `.opencode/agents/*.md`, commands in
 * `.opencode/commands/*.md`, MCP servers under `mcp.servers` and instructions under
 * `instructions` in `opencode.json`. In user scope, `~/.config/opencode/`. OpenCode runs no hook
 * command (only plugins): hooks are reported, not deployed.
 */
export const opencodeAdapter: Adapter = (content, ctx) => {
  const r = emptyResult();
  const user = ctx.scope === 'user';
  const base = user ? '.config/opencode' : '.opencode';
  const skillsDir = ctx.legacySkillPaths ? `${base}/skills` : '.agents/skills';
  r.files.push(...skillFiles(selectedSkills(content, ctx), skillsDir, 'opencode'));

  for (const a of content.agents) {
    if (a.frontmatterError) r.diagnostics.push(unparsedFrontmatterDiagnostic(a, 'opencode'));
    const fm = a.frontmatter ?? {};
    const out: Record<string, unknown> = {
      description: typeof fm.description === 'string' ? fm.description : `Agent ${a.name}`,
      mode: 'subagent',
    };
    const dropped: string[] = [];
    // OpenCode names a model "provider/model": a bare alias such as "sonnet" means nothing there.
    if (typeof fm.model === 'string' && fm.model.includes('/')) out.model = fm.model;
    else if (fm.model !== undefined) dropped.push('model');
    if (fm.tools !== undefined) dropped.push('tools');
    if (dropped.length > 0) r.diagnostics.push(capabilityDiagnostic(a, 'opencode', dropped));
    r.files.push({
      path: `${base}/agents/${a.name}.md`,
      bytes: text(withFrontmatter(out, a.body)),
      primitive: 'agent',
      target: 'opencode',
    });
  }

  for (const p of content.prompts) {
    const out: Record<string, unknown> = {};
    if (typeof p.frontmatter?.description === 'string') out.description = p.frontmatter.description;
    r.files.push({
      path: `${base}/commands/${p.name}.md`,
      bytes: text(withFrontmatter(out, p.body)),
      primitive: 'command',
      target: 'opencode',
    });
  }

  // Configuration file: the existing one if the project has one, `opencode.json` otherwise.
  const configDir = user ? '.config/opencode/' : '';
  const configPath = ctx.exists?.(`${configDir}opencode.jsonc`)
    ? `${configDir}opencode.jsonc`
    : `${configDir}opencode.json`;
  // The schema is declared only in a file Agenteca creates: an existing file is given back unchanged.
  const ensureSchema: MergedEntryRecord[] = ctx.exists?.(configPath)
    ? []
    : [{ type: 'ensure', keyPath: ['$schema'], value: CONFIG_SCHEMA }];

  const instructionEntries: MergedEntryRecord[] = [];
  for (const i of content.instructions) {
    if (i.frontmatter?.applyTo !== undefined) {
      r.diagnostics.push({
        code: 'INSTRUCTION_SCOPE_WIDENED',
        message: t(
          'instruction "{0}" → opencode: OpenCode applies instructions to every file; "applyTo" is not kept.',
          [i.name],
        ),
        path: i.sourcePath,
      });
    }
    const file = `${base}/instructions/${i.name}.md`;
    r.files.push({
      path: file,
      bytes: text(i.body.trimStart()),
      primitive: 'instruction',
      target: 'opencode',
    });
    instructionEntries.push({ type: 'append', keyPath: ['instructions'], value: user ? `~/${file}` : file });
  }
  if (instructionEntries.length > 0) {
    r.merges.push({
      path: configPath,
      format: 'json',
      kind: 'instructions',
      target: 'opencode',
      entries: [...ensureSchema, ...instructionEntries],
    });
  }

  for (const h of content.hooks) {
    r.diagnostics.push({
      code: 'HOOK_TARGET_UNSUPPORTED',
      message: t('hook "{0}" → opencode: OpenCode runs no hook commands (only plugins); not deployed.', [
        h.name,
      ]),
      path: h.sourcePath,
    });
  }

  const mcp = deployableMcp(content.mcp, 'opencode');
  r.diagnostics.push(...mcp.diagnostics);
  // A server over SSE is left out below.
  r.executables.push(...mcp.executables.filter((e) => e.detail !== 'sse'));
  const mcpEntries: MergedEntryRecord[] = [];
  for (const m of mcp.servers) {
    const value: Record<string, unknown> = {};
    if (m.transport === 'stdio') {
      value.type = 'local';
      value.command = [m.command!, ...(m.args ?? [])].map((a) => convertVars(a, 'opencode'));
      const env = convertVarMap(m.env, 'opencode');
      if (env) value.environment = env;
    } else if (m.transport === 'sse') {
      r.diagnostics.push({
        code: 'MCP_TRANSPORT_UNSUPPORTED',
        message: t(
          'MCP server "{0}" → opencode: the SSE transport is not documented by OpenCode, server skipped.',
          [m.name],
        ),
      });
      continue;
    } else {
      value.type = 'remote';
      value.url = convertVars(m.url!, 'opencode');
      const headers = convertVarMap(m.headers, 'opencode');
      if (headers) value.headers = headers;
    }
    mcpEntries.push({ type: 'key', keyPath: ['mcp', 'servers', m.name], value });
  }
  if (mcpEntries.length > 0) {
    const op: MergeOp = {
      path: configPath,
      format: 'json',
      kind: 'mcp',
      target: 'opencode',
      entries: [...ensureSchema, ...mcpEntries],
    };
    r.merges.push(op);
  }
  return r;
};
