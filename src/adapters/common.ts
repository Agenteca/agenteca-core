import type { Diagnostic } from '../errors.js';
import type { McpDependency, Target } from '../manifest.js';
import type { HookGroup, HookPrimitive, PackageContent, SkillPrimitive, TextPrimitive } from '../package.js';
import type { MergedEntryRecord } from '../lockfile.js';
import type { AdapterContext, AdapterResult, ExecutableNotice, FileOp } from './types.js';
import { withFrontmatter } from '../yaml.js';
import { t } from '../i18n.js';

export function emptyResult(): AdapterResult {
  return { files: [], merges: [], executables: [], diagnostics: [] };
}

export function text(s: string): Buffer {
  return Buffer.from(s, 'utf8');
}

/** Skills kept, applying the `skills:` subset if any. */
export function selectedSkills(content: PackageContent, ctx: AdapterContext): SkillPrimitive[] {
  if (!ctx.skillSubset || ctx.skillSubset.length === 0) return content.skills;
  return content.skills.filter((s) => ctx.skillSubset!.includes(s.name));
}

export function skillFiles(skills: SkillPrimitive[], baseDir: string, target: Target): FileOp[] {
  const out: FileOp[] = [];
  for (const s of skills) {
    for (const f of s.files) {
      const op: FileOp = {
        path: `${baseDir}/${s.name}/${f.relPath}`,
        bytes: f.bytes,
        primitive: 'skill',
        target,
      };
      if (f.executable) op.executable = true;
      out.push(op);
    }
  }
  return out;
}

export function toolList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
  }
  return undefined;
}

/**
 * Diagnostic required by req-tg-006 when a capability restriction declared
 * by the source agent cannot be reproduced exactly.
 */
export function capabilityDiagnostic(agent: TextPrimitive, target: Target, dropped: string[]): Diagnostic {
  return {
    code: 'AGENT_CAPABILITY_NOT_PRESERVED',
    message: t(
      'agent "{0}" → {1}: the fields {2} are not reproduced exactly; the generated agent may have broader access than declared.',
      [agent.name, target, dropped.map((d) => `"${d}"`).join(', ')],
    ),
    path: agent.sourcePath,
  };
}

export function unparsedFrontmatterDiagnostic(agent: TextPrimitive, target: Target): Diagnostic {
  return {
    code: 'AGENT_CAPABILITY_UNVERIFIED',
    message: t('agent "{0}" → {1}: unreadable front matter, capability restrictions could not be verified.', [
      agent.name,
      target,
    ]),
    path: agent.sourcePath,
  };
}

/** Table of hook events: canonical name (Claude form) → native name per target. */
const HOOK_EVENTS: Record<string, Partial<Record<Target, string | null>>> = {
  SessionStart: {
    claude: 'SessionStart',
    codex: 'SessionStart',
    copilot: 'sessionStart',
    cursor: 'sessionStart',
    opencode: null,
  },
  SessionEnd: {
    claude: 'SessionEnd',
    codex: 'SessionEnd',
    copilot: 'sessionEnd',
    cursor: 'sessionEnd',
    opencode: null,
  },
  UserPromptSubmit: {
    claude: 'UserPromptSubmit',
    codex: 'UserPromptSubmit',
    copilot: 'userPromptSubmitted',
    cursor: 'beforeSubmitPrompt',
    opencode: null,
  },
  PreToolUse: {
    claude: 'PreToolUse',
    codex: 'PreToolUse',
    copilot: 'preToolUse',
    cursor: 'preToolUse',
    opencode: null,
  },
  PostToolUse: {
    claude: 'PostToolUse',
    codex: 'PostToolUse',
    copilot: 'postToolUse',
    cursor: 'postToolUse',
    opencode: null,
  },
  Stop: { claude: 'Stop', codex: 'Stop', copilot: 'agentStop', cursor: 'stop', opencode: null },
  SubagentStart: {
    claude: 'SubagentStart',
    codex: 'SubagentStart',
    copilot: 'subagentStart',
    cursor: 'subagentStart',
    opencode: null,
  },
  SubagentStop: {
    claude: 'SubagentStop',
    codex: 'SubagentStop',
    copilot: 'subagentStop',
    cursor: 'subagentStop',
    opencode: null,
  },
  PreCompact: {
    claude: 'PreCompact',
    codex: 'PreCompact',
    copilot: 'preCompact',
    cursor: 'preCompact',
    opencode: null,
  },
};

/**
 * Targets that name their hook events like Claude Code: every canonical event (`'all'`) or only
 * the documented ones. Checked in the official documentation on 19 December 2026.
 */
const CLAUDE_FORM_EVENTS: Partial<Record<Target, readonly string[] | 'all'>> = {
  antigravity: ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop'],
  codebuddy: 'all',
  junie: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd'],
  kimi: 'all',
  qoder: 'all',
  qwen: 'all',
  trae: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
  zcode: ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop'],
};

/** Targets with their own event names (checked in the official documentation on 19 December 2026). */
const NATIVE_EVENTS: Partial<Record<Target, Record<string, string>>> = {
  gemini: {
    SessionStart: 'SessionStart',
    SessionEnd: 'SessionEnd',
    UserPromptSubmit: 'BeforeAgent',
    PreToolUse: 'BeforeTool',
    PostToolUse: 'AfterTool',
    Stop: 'AfterAgent',
    PreCompact: 'PreCompress',
  },
  mistral: {
    SessionStart: 'session_start',
    SessionEnd: 'session_end',
    UserPromptSubmit: 'pre_agent',
    PreToolUse: 'pre_tool',
    PostToolUse: 'post_tool',
    Stop: 'post_agent',
  },
};

function nativeEvent(canonical: string, target: Target): string | null {
  const row = HOOK_EVENTS[canonical]!;
  if (target in row) return row[target] ?? null;
  const native = NATIVE_EVENTS[target];
  if (native) return native[canonical] ?? null;
  const form = CLAUDE_FORM_EVENTS[target];
  return form === 'all' || form?.includes(canonical) ? canonical : null;
}

const HOOK_ALIASES: Record<string, string> = {
  sessionstart: 'SessionStart',
  sessionend: 'SessionEnd',
  userpromptsubmit: 'UserPromptSubmit',
  userpromptsubmitted: 'UserPromptSubmit',
  beforesubmitprompt: 'UserPromptSubmit',
  pretooluse: 'PreToolUse',
  posttooluse: 'PostToolUse',
  agentstop: 'Stop',
  subagentstart: 'SubagentStart',
  subagentstop: 'SubagentStop',
  precompact: 'PreCompact',
};

function canonicalEvent(source: string): string | undefined {
  if (source in HOOK_EVENTS) return source;
  if (source === 'stop') return undefined; // lowercase "stop" is native nowhere except Cursor: ambiguous, not guessed
  return HOOK_ALIASES[source.toLowerCase()];
}

export interface TranslatedHook {
  hookName: string;
  event: string;
  matcher?: string;
  command: string;
  timeout?: number;
}

/** Whether the command of a hook starts a script that comes with the package: such a hook is not installed. */
const startsBundledScript = (command: string): boolean =>
  /\$\{?[A-Z_]*PLUGIN_ROOT\}?/.test(command) || /(^|\s|["'])\.\.?\//.test(command);

/** What a shell reads as it is, on every system: the name of a program, and an argument. */
const PLAIN_PROGRAM = /^[\w@+:./-]+$/;
const PLAIN_ARGUMENT = /^[\w@+=:,./-]+$/;

/**
 * The whole command of a hook. Claude Code also takes it in two parts, `command` and `args`, started
 * without a shell: `command` alone would start another program (`bash` with no script runs what it is
 * sent, the words of the person included). `line` is undefined when one line cannot say the same thing:
 * arguments that a shell would change, another shell, or a condition (`if`) that the tools do not have.
 */
export function hookCommand(handler: Record<string, unknown>): { shown: string; line?: string } {
  const command = typeof handler.command === 'string' ? handler.command : '';
  const { args, shell } = handler;
  const parts = args === undefined || args === null ? [] : Array.isArray(args) ? args : [args];
  const shown = [command, ...parts.map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))].join(' ');
  const plain =
    args === undefined ||
    (Array.isArray(args) &&
      PLAIN_PROGRAM.test(command) &&
      args.every((a) => typeof a === 'string' && PLAIN_ARGUMENT.test(a)));
  const same = plain && handler.if === undefined && (shell === undefined || shell === 'bash');
  return command.trim() && same ? { shown, line: shown } : { shown };
}

/** What is left out of a hook for every tool, whatever the tool; undefined when nothing is. */
export function hookLeftOut(hook: HookPrimitive): 'all' | 'some' | undefined {
  const handlers = Object.values(hook.events).flatMap((groups) => groups.flatMap((g) => g.hooks));
  const out = handlers.filter((h) => {
    const { shown, line } = hookCommand(h);
    return (h.type ?? 'command') !== 'command' || startsBundledScript(shown) || line === undefined;
  });
  if (out.length === 0) return undefined;
  return out.length === handlers.length ? 'all' : 'some';
}

/**
 * Translates the hooks of a package for a target. Anything that has no
 * safe equivalent is skipped with a diagnostic, never guessed.
 */
export function translateHooks(
  hooks: HookPrimitive[],
  target: Target,
  opts: { supportsMatcher: boolean; passUnknownEvents?: boolean },
): { hooks: TranslatedHook[]; diagnostics: Diagnostic[]; executables: ExecutableNotice[] } {
  const out: TranslatedHook[] = [];
  const diagnostics: Diagnostic[] = [];
  const executables: ExecutableNotice[] = [];
  const skip = (h: HookPrimitive, code: string, message: string): void => {
    diagnostics.push({
      code,
      message: t('hook "{0}" → {1}: {2}', [h.name, target, message]),
      path: h.sourcePath,
    });
  };
  for (const h of hooks) {
    for (const [sourceEvent, groups] of Object.entries(h.events)) {
      const canonical = canonicalEvent(sourceEvent);
      let event: string | null | undefined = canonical ? nativeEvent(canonical, target) : undefined;
      if (!event && opts.passUnknownEvents && /^[A-Z][A-Za-z]+$/.test(sourceEvent)) event = sourceEvent;
      if (!event) {
        skip(h, 'HOOK_EVENT_UNSUPPORTED', t('event "{0}" has no equivalent, skipped', [sourceEvent]));
        continue;
      }
      for (const group of groups as HookGroup[]) {
        if (group.matcher && !opts.supportsMatcher) {
          skip(
            h,
            'HOOK_MATCHER_UNSUPPORTED',
            t(
              'the matcher "{0}" does not exist on this target; hook skipped so that it is not widened to every tool',
              [group.matcher],
            ),
          );
          continue;
        }
        for (const handler of group.hooks) {
          const type = handler.type ?? 'command';
          if (type !== 'command' || typeof handler.command !== 'string' || !handler.command.trim()) {
            skip(
              h,
              'HOOK_TYPE_UNSUPPORTED',
              t('handler of type "{0}" is not supported, skipped', [String(type)]),
            );
            continue;
          }
          const { shown, line: command } = hookCommand(handler);
          if (startsBundledScript(shown)) {
            skip(
              h,
              'HOOK_SCRIPT_BUNDLE_UNSUPPORTED',
              t(
                'the command refers to a script in the package; deploying hook scripts is not supported in v0.1, hook skipped',
              ),
            );
            continue;
          }
          if (command === undefined) {
            skip(
              h,
              'HOOK_COMMAND_UNSUPPORTED',
              t('the command "{0}" cannot be written as one line that does the same thing, hook skipped', [
                shown,
              ]),
            );
            continue;
          }
          const translated: TranslatedHook = { hookName: h.name, event, command };
          if (group.matcher) translated.matcher = group.matcher;
          if (typeof handler.timeout === 'number') translated.timeout = handler.timeout;
          out.push(translated);
          executables.push({ kind: 'hook', target, name: h.name, detail: event, command });
        }
      }
    }
  }
  return { hooks: out, diagnostics, executables };
}

/** `plain`: `${VAR}`; `env-prefixed`: `${env:VAR}`; `opencode`: `{env:VAR}`. */
export type VarStyle = 'plain' | 'env-prefixed' | 'opencode';

/** Converts `${VAR}` / `${env:VAR}` variable references to the style of the target. */
export function convertVars(value: string, style: VarStyle): string {
  if (style === 'plain') return value.replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, '${$1}');
  if (style === 'opencode') return value.replace(/\$\{(?:env:)?([A-Za-z_][A-Za-z0-9_]*)\}/g, '{env:$1}');
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, '${env:$1}');
}

export function convertVarMap(
  map: Record<string, string> | undefined,
  style: VarStyle,
): Record<string, string> | undefined {
  if (!map || Object.keys(map).length === 0) return undefined;
  return Object.fromEntries(Object.entries(map).map(([k, v]) => [k, convertVars(v, style)]));
}

/** Deployable MCP servers: only self-defined servers are, in v0.1. */
/**
 * `${VAR:-value}` is understood by Claude Code. The other tools would take it letter for letter as the
 * address of the server: they get the value that the author gives by default.
 */
function withDefaults(m: McpDependency): McpDependency {
  // Past the last brace, nothing can match: not looked at, or a hostile text would take seconds.
  const plain = (v: string): string => {
    const end = v.lastIndexOf('}') + 1;
    return v.slice(0, end).replace(/\$\{(?:env:)?[A-Za-z_][A-Za-z0-9_]*:-([^}]*)\}/g, '$1') + v.slice(end);
  };
  // Empty by default: left out, rather than sent empty.
  const each = (map: Record<string, string>): Record<string, string> =>
    Object.fromEntries(
      Object.entries(map)
        .map(([k, v]) => [k, plain(v)] as const)
        .filter(([k, v]) => v !== '' || map[k] === ''),
    );
  return {
    ...m,
    ...(m.command === undefined ? {} : { command: plain(m.command) }),
    ...(m.args ? { args: m.args.map(plain) } : {}),
    ...(m.env ? { env: each(m.env) } : {}),
    ...(m.url === undefined ? {} : { url: plain(m.url) }),
    ...(m.headers ? { headers: each(m.headers) } : {}),
  };
}

export function deployableMcp(
  mcp: McpDependency[],
  target: Target,
  /** The configuration is for Claude Code alone. */
  keepDefaults = false,
): { servers: McpDependency[]; diagnostics: Diagnostic[]; executables: ExecutableNotice[] } {
  const servers: McpDependency[] = [];
  const diagnostics: Diagnostic[] = [];
  const executables: ExecutableNotice[] = [];
  for (const declared of mcp) {
    const m = keepDefaults ? declared : withDefaults(declared);
    if (m.registry !== false) {
      diagnostics.push({
        code: 'MCP_REGISTRY_UNSUPPORTED',
        message: t(
          'MCP server "{0}" → {1}: resolution through an MCP registry is not supported in v0.1; declare it with "registry: false".',
          [m.name, target],
        ),
      });
      continue;
    }
    const usesInput = [
      m.command,
      m.url,
      ...(m.args ?? []),
      ...Object.values(m.env ?? {}),
      ...Object.values(m.headers ?? {}),
    ].some((v) => typeof v === 'string' && v.includes('${input:'));
    if (usesInput && target !== 'copilot') {
      diagnostics.push({
        code: 'MCP_INPUT_UNSUPPORTED',
        message: t(
          'MCP server "{0}" → {1}: ${input:…} variables only exist in VS Code; value passed as is.',
          [m.name, target],
        ),
      });
    }
    servers.push(m);
    executables.push({
      kind: 'mcp',
      target,
      name: m.name,
      detail: m.transport ?? 'stdio',
      command: m.transport === 'stdio' ? [m.command, ...(m.args ?? [])].join(' ') : (m.url ?? ''),
    });
  }
  return { servers, diagnostics, executables };
}

export function isRemote(m: McpDependency): boolean {
  return m.transport !== 'stdio';
}

/** Globs of the `applyTo` field of an instruction (string separated by commas, or list). */
export function applyToGlobs(i: TextPrimitive): string[] {
  const applyTo = i.frontmatter?.applyTo;
  if (typeof applyTo === 'string') {
    return applyTo
      .split(',')
      .map((g) => g.trim())
      .filter(Boolean);
  }
  return Array.isArray(applyTo) ? applyTo.map(String) : [];
}

/**
 * Subagent as a Markdown file with front matter (`name`, `description`, `tools`), the form shared by
 * Claude Code and the tools that follow it. Tool names are specific to each product: they are passed
 * as is and reported; a model alias (`sonnet`…) means nothing outside Claude Code, so it is dropped.
 */
export function markdownAgent(
  a: TextPrimitive,
  target: Target,
  dir: string,
  toolsFormat: 'list' | 'csv',
): { file: FileOp; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  if (a.frontmatterError) diagnostics.push(unparsedFrontmatterDiagnostic(a, target));
  const fm = a.frontmatter ?? {};
  const out: Record<string, unknown> = {
    name: a.name,
    description: typeof fm.description === 'string' ? fm.description : `Agent ${a.name}`,
  };
  const reported: string[] = [];
  const tools = toolList(fm.tools);
  if (tools) {
    out.tools = toolsFormat === 'csv' ? tools.join(', ') : tools;
    reported.push('tools');
  }
  if (fm.model !== undefined && fm.model !== 'inherit') reported.push('model');
  if (reported.length > 0) diagnostics.push(capabilityDiagnostic(a, target, reported));
  return {
    file: {
      path: `${dir}/${a.name}.md`,
      bytes: text(withFrontmatter(out, a.body)),
      primitive: 'agent',
      target,
    },
    diagnostics,
  };
}

/** Command as a Markdown file, keeping only the listed front matter fields. */
export function markdownCommand(p: TextPrimitive, target: Target, dir: string, keep: string[]): FileOp {
  const fm = p.frontmatter ?? {};
  const out: Record<string, unknown> = {};
  for (const k of keep) if (fm[k] !== undefined) out[k] = fm[k];
  return {
    path: `${dir}/${p.name}.md`,
    bytes: text(withFrontmatter(out, p.body)),
    primitive: 'command',
    target,
  };
}

/**
 * Hook groups in the Claude Code form: `hooks.<Event>[] = { matcher?, hooks: [{ type, command, timeout? }] }`.
 * `ungrouped`: the events whose list holds the handlers themselves.
 */
export function claudeFormHookEntries(
  hooks: TranslatedHook[],
  keyPrefix: string[] = ['hooks'],
  ungrouped: readonly string[] = [],
): MergedEntryRecord[] {
  return hooks.map((h) => {
    const handler: Record<string, unknown> = { type: 'command', command: h.command };
    if (h.timeout !== undefined) handler.timeout = h.timeout;
    if (ungrouped.includes(h.event))
      return { type: 'append' as const, keyPath: [...keyPrefix, h.event], value: handler };
    const group: Record<string, unknown> = h.matcher
      ? { matcher: h.matcher, hooks: [handler] }
      : { hooks: [handler] };
    return { type: 'append' as const, keyPath: [...keyPrefix, h.event], value: group };
  });
}

/** MCP server in the Claude Code form (`type`, `command`/`args`/`env` or `url`/`headers`). */
export function claudeFormMcp(m: McpDependency): Record<string, unknown> {
  const value: Record<string, unknown> = {};
  if (m.transport === 'stdio') {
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
  return value;
}

/**
 * For a tool that does not document how it expands variables: reports the servers whose
 * configuration holds `${…}` references, written as is (`allowed`: references the tool expands).
 */
export function literalVarsDiagnostics(
  servers: McpDependency[],
  target: Target,
  label: string,
  allowed?: RegExp,
): Diagnostic[] {
  const out: Diagnostic[] = [];
  for (const m of servers) {
    const values = [
      m.command,
      m.url,
      ...(m.args ?? []),
      ...Object.values(m.env ?? {}),
      ...Object.values(m.headers ?? {}),
    ];
    const refs = values
      .filter((v): v is string => typeof v === 'string')
      .flatMap((v) => [...v.slice(0, v.lastIndexOf('}') + 1).matchAll(/\$\{[^}]*\}/g)].map((x) => x[0]))
      .filter((ref) => !allowed?.test(ref));
    if (refs.length === 0) continue;
    out.push({
      code: 'MCP_VARIABLES_NOT_EXPANDED',
      message: t(
        'MCP server "{0}" → {1}: {2} does not document the expansion of variables; {3} is written as is.',
        [m.name, target, label, [...new Set(refs)].join(', ')],
      ),
    });
  }
  return out;
}

/** A primitive the target cannot receive: reported, not deployed. */
export function notDeployed(
  code: string,
  kind: 'agent' | 'command' | 'instruction' | 'hook' | 'mcp',
  p: { name: string; sourcePath?: string },
  target: Target,
  reason: string,
): Diagnostic {
  const message =
    kind === 'agent'
      ? t('agent "{0}" → {1}: {2}; not deployed.', [p.name, target, reason])
      : kind === 'command'
        ? t('command "{0}" → {1}: {2}; not deployed.', [p.name, target, reason])
        : kind === 'instruction'
          ? t('instruction "{0}" → {1}: {2}; not deployed.', [p.name, target, reason])
          : kind === 'hook'
            ? t('hook "{0}" → {1}: {2}; not deployed.', [p.name, target, reason])
            : t('MCP server "{0}" → {1}: {2}; not deployed.', [p.name, target, reason]);
  const d: Diagnostic = { code, message };
  if (p.sourcePath) d.path = p.sourcePath;
  return d;
}

/** A command as a skill (Codex, Antigravity, Mistral Vibe): the same bytes for every target, so that the copy is shared. */
export function commandSkillBytes(p: TextPrimitive): Buffer {
  const description =
    typeof p.frontmatter?.description === 'string' ? p.frontmatter.description : `Commande ${p.name}`;
  return text(withFrontmatter({ name: p.name, description }, p.body));
}

/**
 * An agent as a skill, for a target without agents (DeepSeek Harness, TRAE): its instructions become
 * those of a skill of the same name, which the assistant uses when a request calls for it. The same
 * bytes for every target, in English whatever the language of ahub, so that a copy is shared and
 * its hash is the same on every computer.
 */
export function agentSkillBytes(a: TextPrimitive): Buffer {
  const description =
    typeof a.frontmatter?.description === 'string' ? a.frontmatter.description : `Agent ${a.name}`;
  const intro = `Use this skill as the agent "${a.name}": follow the instructions below.`;
  return text(withFrontmatter({ name: a.name, description }, `${intro}\n\n${a.body.replace(/^\s+/, '')}`));
}

/**
 * Agents converted to skills, for a target that has no agents. A name that is not valid for a
 * skill, or already taken by a skill or a command of the package, is reported and skipped.
 */
export function agentsAsSkills(
  content: PackageContent,
  target: Target,
  dir: string,
): { files: FileOp[]; diagnostics: Diagnostic[] } {
  const files: FileOp[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const a of content.agents) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(a.name)) {
      diagnostics.push({
        code: 'AGENT_NAME_UNSUPPORTED',
        message: t('agent "{0}" → {1}: name is not valid for a skill, skipped', [a.name, target]),
        path: a.sourcePath,
      });
      continue;
    }
    if (content.skills.some((s) => s.name === a.name) || content.prompts.some((p) => p.name === a.name)) {
      diagnostics.push({
        code: 'AGENT_SHADOWED',
        message: t(
          'agent "{0}" → {1}: a skill or a command with the same name already exists, agent skipped',
          [a.name, target],
        ),
        path: a.sourcePath,
      });
      continue;
    }
    files.push({ path: `${dir}/${a.name}/SKILL.md`, bytes: agentSkillBytes(a), primitive: 'agent', target });
  }
  return { files, diagnostics };
}

/**
 * Commands converted to skills, for a target that has no commands of its own. A name that is not
 * valid for a skill, or already taken by a skill of the package, is reported and skipped.
 */
export function commandsAsSkills(
  content: PackageContent,
  target: Target,
  dir: string,
): { files: FileOp[]; diagnostics: Diagnostic[] } {
  const files: FileOp[] = [];
  const diagnostics: Diagnostic[] = [];
  for (const p of content.prompts) {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(p.name)) {
      diagnostics.push({
        code: 'COMMAND_NAME_UNSUPPORTED',
        message: t('command "{0}" → {1}: name is not valid for a skill, skipped', [p.name, target]),
        path: p.sourcePath,
      });
      continue;
    }
    if (content.skills.some((s) => s.name === p.name)) {
      diagnostics.push({
        code: 'COMMAND_SHADOWED',
        message: t('command "{0}" → {1}: a skill with the same name already exists, command skipped', [
          p.name,
          target,
        ]),
        path: p.sourcePath,
      });
      continue;
    }
    files.push({
      path: `${dir}/${p.name}/SKILL.md`,
      bytes: commandSkillBytes(p),
      primitive: 'command',
      target,
    });
  }
  return { files, diagnostics };
}
