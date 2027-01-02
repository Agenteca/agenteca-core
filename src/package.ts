import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { hookLeftOut } from './adapters/common.js';
import { packageScripts } from './changes.js';
import { AhubError, type Diagnostic } from './errors.js';
import { MARKETPLACE_SEARCH_ORDER, parseMarketplace } from './marketplace.js';
import { MANIFEST_FILE, type Manifest, ManifestFile, type McpDependency } from './manifest.js';
import { readShared, type SharedFiles } from './shared.js';
import { splitFrontmatter } from './yaml.js';
import { t } from './i18n.js';

export type PackageLayout = 'apm_package' | 'skill_bundle' | 'skill_collection' | 'plugin' | 'hook_package';

export interface PkgFile {
  /** Relative (POSIX) path to the root of the primitive or of the package. */
  relPath: string;
  bytes: Buffer;
  executable: boolean;
}

export interface SkillPrimitive {
  kind: 'skill';
  name: string;
  description?: string;
  /** Path of the skill's folder in the package. */
  sourceDir: string;
  /** Files of the skill, paths relative to the skill's folder. */
  files: PkgFile[];
}

export interface TextPrimitive {
  kind: 'agent' | 'prompt' | 'instruction';
  name: string;
  sourcePath: string;
  frontmatter: Record<string, unknown> | null;
  /** The front matter exists but could not be read as a mapping. */
  frontmatterError?: string;
  body: string;
  raw: Buffer;
}

/** Normalised group of hooks (Claude form: optional matcher + handlers). */
export interface HookGroup {
  matcher?: string;
  hooks: Array<Record<string, unknown>>;
}

export interface HookPrimitive {
  kind: 'hook';
  name: string;
  sourcePath: string;
  /** Event name as written by the author → groups. */
  events: Record<string, HookGroup[]>;
  raw: Buffer;
}

/** A script that chains the agents of a plugin. Only Claude Code runs them. */
export interface WorkflowPrimitive {
  kind: 'workflow';
  /** The name it gives itself (`meta.name`). */
  name: string;
  sourcePath: string;
  raw: Buffer;
}

/** `package_type` of the lockfile, under the names of the apm tool: it restores a package from them. */
export type PackageType =
  | 'apm_package'
  | 'hybrid'
  | 'skill_bundle'
  | 'agent_plugin'
  | 'marketplace_plugin'
  | 'claude_skill'
  | 'hook_package';

export interface PackageContent {
  layout: PackageLayout;
  packageType: PackageType;
  name: string;
  version?: string;
  description?: string;
  license?: string;
  manifest?: Manifest;
  skills: SkillPrimitive[];
  agents: TextPrimitive[];
  prompts: TextPrimitive[];
  instructions: TextPrimitive[];
  hooks: HookPrimitive[];
  workflows: WorkflowPrimitive[];
  mcp: McpDependency[];
  /**
   * Nothing in the repository itself, but a marketplace of several extensions: where each one is, from the
   * root of the package (`./plugins/pdf`) or in another repository (`owner/repo`).
   */
  choices?: string[];
  /** Files outside of all these that their texts name, to install with them. */
  shared?: SharedFiles;
  /** Every source file taken into account, for the scan and the preview. */
  sourceFiles: PkgFile[];
  diagnostics: Diagnostic[];
}

const MAX_FILE_BYTES = 5 * 1024 * 1024;
const MAX_FILES = 2000;
/** A larger `apm.yml` in a package would hold up whoever reads it: YAML takes seconds for each megabyte. */
const MAX_MANIFEST_BYTES = 256 * 1024;
const SKILL_NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

async function isDir(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isDirectory();
  } catch {
    return false;
  }
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await lstat(p)).isFile();
  } catch {
    return false;
  }
}

/**
 * Walks a folder without ever following a symbolic link. Links,
 * files that are too large and `.git` are skipped with a diagnostic.
 */
async function walk(root: string, rel: string, diagnostics: Diagnostic[], out: PkgFile[]): Promise<void> {
  const abs = rel ? path.join(root, rel) : root;
  const entries = await readdir(abs, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.name === '.git' || entry.name === 'node_modules') continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const childAbs = path.join(root, childRel);
    const st = await lstat(childAbs);
    if (st.isSymbolicLink()) {
      diagnostics.push({
        code: 'SYMLINK_SKIPPED',
        message: t('symbolic link skipped: {0}', [childRel]),
        path: childRel,
      });
    } else if (st.isDirectory()) {
      await walk(root, childRel, diagnostics, out);
    } else if (st.isFile()) {
      if (st.size > MAX_FILE_BYTES) {
        diagnostics.push({
          code: 'FILE_TOO_LARGE',
          message: t('file skipped (> 5 MB): {0}', [childRel]),
          path: childRel,
        });
        continue;
      }
      if (out.length >= MAX_FILES) {
        throw new AhubError('PACKAGE_INVALID', t('the package has more than {0} files', [MAX_FILES]));
      }
      out.push({ relPath: childRel, bytes: await readFile(childAbs), executable: (st.mode & 0o111) !== 0 });
    }
  }
}

async function listFiles(root: string, diagnostics: Diagnostic[]): Promise<PkgFile[]> {
  const out: PkgFile[] = [];
  if (await isDir(root)) await walk(root, '', diagnostics, out);
  return out;
}

function safeName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) && !name.includes('..');
}

/** The text of a skill, with its folder as `name` when its front matter gives no name at all. */
function withSkillName(bytes: Buffer, name: string): Buffer {
  const text = bytes.toString('utf8');
  const { frontmatter, error } = splitFrontmatter(text, 'SKILL.md');
  if (error || !frontmatter || (frontmatter.name ?? null) !== null) return bytes;
  if (!SKILL_NAME_RE.test(name) || 'name' in frontmatter) return bytes;
  return Buffer.from(text.replace(/^(\uFEFF?---[ \t]*(\r?\n))/, `$1name: ${name}$2`), 'utf8');
}

async function readSkill(
  dir: string,
  name: string,
  sourceDir: string,
  diagnostics: Diagnostic[],
): Promise<SkillPrimitive | undefined> {
  if (!(await isFile(path.join(dir, 'SKILL.md')))) return undefined;
  if (!safeName(name)) {
    diagnostics.push({
      code: 'SKILL_NAME_INVALID',
      message: t('skill skipped, unsafe folder name: {0}', [name]),
      path: sourceDir,
    });
    return undefined;
  }
  const files = await listFiles(dir, diagnostics);
  const md = files.find((f) => f.relPath === 'SKILL.md')!;
  // Only Claude Code takes the folder for the name of a skill that gives none: the others skip it.
  md.bytes = withSkillName(md.bytes, name);
  const { frontmatter, error } = splitFrontmatter(md.bytes.toString('utf8'), `${sourceDir}/SKILL.md`);
  const where = `${sourceDir}/SKILL.md`;
  if (error || !frontmatter) {
    diagnostics.push({
      code: 'SKILL_FRONTMATTER_INVALID',
      message: t('{0}: front matter missing or unreadable{1}', [where, error ? ` (${error})` : '']),
      path: where,
    });
  } else {
    // Checks of the Agent Skills standard (agentskills.io/specification).
    const fmName = frontmatter.name;
    if (typeof fmName !== 'string' || !SKILL_NAME_RE.test(fmName) || fmName.length > 64) {
      diagnostics.push({
        code: 'SKILL_NAME_INVALID',
        message: t('{0}: "name" must be 1 to 64 characters: a-z, 0-9, hyphens', [where]),
        path: where,
      });
    } else if (fmName !== name) {
      diagnostics.push({
        code: 'SKILL_NAME_MISMATCH',
        message: t('{0}: "name" ({1}) differs from the folder ({2})', [where, fmName, name]),
        path: where,
      });
    }
    const desc = frontmatter.description;
    if (typeof desc !== 'string' || desc.length === 0 || desc.length > 1024) {
      diagnostics.push({
        code: 'SKILL_DESCRIPTION_INVALID',
        message: t('{0}: "description" must be 1 to 1024 characters', [where]),
        path: where,
      });
    }
  }
  const skill: SkillPrimitive = { kind: 'skill', name, sourceDir, files };
  if (typeof frontmatter?.description === 'string') skill.description = frontmatter.description;
  return skill;
}

async function foldersOf(abs: string): Promise<string[]> {
  if (!(await isDir(abs))) return [];
  const entries = await readdir(abs, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort((a, b) => (a < b ? -1 : 1));
}

async function readSkillsDir(
  root: string,
  relDir: string,
  diagnostics: Diagnostic[],
): Promise<SkillPrimitive[]> {
  const out: SkillPrimitive[] = [];
  for (const name of await foldersOf(path.join(root, relDir))) {
    const skill = await readSkill(path.join(root, relDir, name), name, `${relDir}/${name}`, diagnostics);
    if (skill) out.push(skill);
  }
  return out;
}

/** Folders at the root of a repository that hold a skill to copy or to test, not one to use. */
const NOT_A_SKILL = /^(\..*|node_modules|templates?|examples?|tests?|docs)$/;
/** Where a repository keeps the skills of its own assistants, when it has them nowhere else. */
const ASSISTANT_SKILLS = ['.claude/skills', '.agents/skills'];

/**
 * The skills of a repository that follows none of the layouts: arranged by theme
 * (`skills/<theme>/<name>`), one folder each at the root, or in the folder of an assistant.
 */
async function findSkills(root: string, diagnostics: Diagnostic[]): Promise<SkillPrimitive[]> {
  const out: SkillPrimitive[] = [];
  for (const theme of await foldersOf(path.join(root, 'skills')))
    if (theme !== 'node_modules') out.push(...(await readSkillsDir(root, `skills/${theme}`, diagnostics)));
  if (out.length > 0) return out;
  for (const name of await foldersOf(root)) {
    if (NOT_A_SKILL.test(name)) continue;
    const skill = await readSkill(path.join(root, name), name, name, diagnostics);
    if (skill) out.push(skill);
  }
  if (out.length > 0) return out;
  for (const folder of ASSISTANT_SKILLS) {
    const found = await readSkillsDir(root, folder, diagnostics);
    if (found.length > 0) return found;
  }
  return [];
}

/** The extensions that the marketplace of a repository lists, other than the repository itself. */
async function readChoices(root: string): Promise<string[]> {
  for (const rel of MARKETPLACE_SEARCH_ORDER) {
    const listed = await readJson(path.join(root, rel));
    if (listed === undefined) continue;
    const { entries } = parseMarketplace(listed, { baseDir: '.' }).catalog;
    return [...new Set(entries.map((e) => e.source))].filter((s) => s !== '.');
  }
  return [];
}

/** The folder that an entry of a marketplace names, when it is there. Symbolic links are not followed. */
async function folderIn(root: string, choice: string): Promise<string | undefined> {
  if (!choice.startsWith('./')) return undefined;
  let at = root;
  for (const part of choice.slice(2).split('/')) {
    at = path.join(at, part);
    if (!(await isDir(at))) return undefined;
  }
  return at;
}

const isEmpty = (c: PackageContent): boolean =>
  [c.skills, c.agents, c.prompts, c.instructions, c.hooks, c.workflows, c.mcp].every((x) => x.length === 0);

async function readTextPrimitives(
  root: string,
  relDir: string,
  kind: TextPrimitive['kind'],
  suffix: string,
  diagnostics: Diagnostic[],
): Promise<TextPrimitive[]> {
  const abs = path.join(root, relDir);
  if (!(await isDir(abs))) return [];
  const out: TextPrimitive[] = [];
  const files = (await readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
  for (const f of files) {
    if (!f.isFile() || !f.name.endsWith(suffix)) continue;
    const name = f.name.slice(0, -suffix.length);
    const sourcePath = `${relDir}/${f.name}`;
    if (!safeName(name)) {
      diagnostics.push({
        code: 'NAME_INVALID',
        message: t('file skipped, unsafe name: {0}', [sourcePath]),
        path: sourcePath,
      });
      continue;
    }
    const st = await lstat(path.join(abs, f.name));
    if (st.size > MAX_FILE_BYTES) {
      diagnostics.push({
        code: 'FILE_TOO_LARGE',
        message: t('file skipped (> 5 MB): {0}', [sourcePath]),
        path: sourcePath,
      });
      continue;
    }
    const raw = await readFile(path.join(abs, f.name));
    const { frontmatter, body, error } = splitFrontmatter(raw.toString('utf8'), sourcePath);
    const prim: TextPrimitive = { kind, name, sourcePath, frontmatter, body, raw };
    if (error) {
      prim.frontmatterError = error;
      diagnostics.push({
        code: 'FRONTMATTER_INVALID',
        message: t('{0}: unreadable front matter ({1})', [sourcePath, error]),
        path: sourcePath,
      });
    }
    out.push(prim);
  }
  return out;
}

/** Normalises a hooks file: `{"hooks": {...}}` form or "bare" form keyed by event. */
export function normalizeHookDocument(json: unknown): Record<string, HookGroup[]> | undefined {
  if (json === null || typeof json !== 'object' || Array.isArray(json)) return undefined;
  let events = json as Record<string, unknown>;
  if ('hooks' in events) {
    const inner = events.hooks;
    if (inner === null || typeof inner !== 'object' || Array.isArray(inner)) return undefined;
    events = inner as Record<string, unknown>;
  }
  const out: Record<string, HookGroup[]> = {};
  for (const [event, value] of Object.entries(events)) {
    if (event === 'version' || !Array.isArray(value)) continue;
    const groups: HookGroup[] = [];
    for (const item of value) {
      if (item === null || typeof item !== 'object') continue;
      const o = item as Record<string, unknown>;
      if (Array.isArray(o.hooks)) {
        // Forme Claude : { matcher?, hooks: [gestionnaires] }
        const g: HookGroup = {
          hooks: o.hooks.filter((h) => h && typeof h === 'object') as Array<Record<string, unknown>>,
        };
        if (typeof o.matcher === 'string') g.matcher = o.matcher;
        groups.push(g);
      } else {
        // Copilot form: the handler is directly in the list.
        const handler: Record<string, unknown> = { ...o };
        if (handler.command === undefined && typeof handler.bash === 'string') handler.command = handler.bash;
        if (handler.timeout === undefined && typeof handler.timeoutSec === 'number')
          handler.timeout = handler.timeoutSec;
        if (handler.type === undefined) handler.type = 'command';
        const g: HookGroup = { hooks: [handler] };
        if (typeof o.matcher === 'string') {
          g.matcher = o.matcher;
          delete handler.matcher;
        }
        groups.push(g);
      }
    }
    if (groups.length > 0) out[event] = groups;
  }
  return out;
}

async function readHooks(
  root: string,
  relDirs: string[],
  diagnostics: Diagnostic[],
  fileNames?: string[],
): Promise<HookPrimitive[]> {
  const out: HookPrimitive[] = [];
  for (const relDir of relDirs) {
    const abs = path.join(root, relDir);
    if (!(await isDir(abs))) continue;
    const files = (await readdir(abs, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const f of files) {
      if (!f.isFile() || !f.name.endsWith('.json')) continue;
      if (fileNames && !fileNames.includes(f.name)) continue;
      const sourcePath = `${relDir}/${f.name}`;
      const name = f.name.slice(0, -5);
      if (!safeName(name)) continue;
      const raw = await readFile(path.join(abs, f.name));
      let json: unknown;
      try {
        json = JSON.parse(raw.toString('utf8'));
      } catch {
        diagnostics.push({
          code: 'HOOK_JSON_INVALID',
          message: t('{0}: invalid JSON, hooks skipped', [sourcePath]),
          path: sourcePath,
        });
        continue;
      }
      const events = normalizeHookDocument(json);
      if (!events) {
        diagnostics.push({
          code: 'HOOK_JSON_INVALID',
          message: t('{0}: unrecognised hook structure', [sourcePath]),
          path: sourcePath,
        });
        continue;
      }
      if (Object.keys(events).length === 0) {
        diagnostics.push({
          code: 'HOOK_EMPTY',
          message: t('{0}: no hook declared', [sourcePath]),
          path: sourcePath,
        });
        continue;
      }
      out.push({ kind: 'hook', name, sourcePath, events, raw });
    }
  }
  return out;
}

/** Where the code of a script begins, after its comments. */
function codeStart(text: string): number {
  let at = 0;
  for (;;) {
    at += /^\s*/.exec(text.slice(at, at + 10_000))![0].length;
    const end = text.startsWith('//', at)
      ? text.indexOf('\n', at)
      : text.startsWith('/*', at)
        ? text.indexOf('*/', at + 2) + 1
        : 0;
    if (end <= 0) return at;
    at = end + 1;
  }
}

/** `export const meta = { name: 'scan', … }`: a workflow gives its name first. */
const WORKFLOW_NAME = /^(export\s+const\s+meta\s*=\s*\{(?:[^{}]*?[\s,])?name\s*:\s*)(['"`])([\w.-]+)\2/;

/** The script of a workflow under another name. */
export function renameWorkflow(raw: Buffer, name: string): Buffer {
  const text = raw.toString('utf8');
  const at = codeStart(text);
  const renamed = text
    .slice(at)
    .replace(WORKFLOW_NAME, (_, before: string, quote: string) => before + quote + name + quote);
  return Buffer.from(text.slice(0, at) + renamed, 'utf8');
}

/** A path that a plugin manifest gives, inside the package. */
function declaredPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const rel = path.posix.normalize(value.replace(/\\/g, '/')).replace(/^\.\//, '').replace(/\/$/, '');
  return !rel || rel.startsWith('..') || path.posix.isAbsolute(rel) ? undefined : rel;
}

/** The workflows of a plugin: those of `workflows/`, or the files and the folders that its manifest gives. */
async function readWorkflows(
  root: string,
  declared: unknown,
  diagnostics: Diagnostic[],
): Promise<WorkflowPrimitive[]> {
  const places = declared === undefined ? ['workflows'] : [declared].flat();
  const files: string[] = [];
  for (const place of places) {
    const rel = declaredPath(place);
    if (!rel) continue;
    if (await isFile(path.join(root, rel))) files.push(rel);
    else if (await isDir(path.join(root, rel)))
      files.push(...(await readdir(path.join(root, rel))).sort().map((f) => `${rel}/${f}`));
  }
  const out: WorkflowPrimitive[] = [];
  for (const sourcePath of new Set(files)) {
    const file = path.join(root, sourcePath);
    if (!sourcePath.endsWith('.js') || !(await isFile(file))) continue;
    const raw = (await lstat(file)).size > MAX_FILE_BYTES ? undefined : await readFile(file);
    const text = raw?.toString('utf8') ?? '';
    const name = WORKFLOW_NAME.exec(text.slice(codeStart(text)))?.[3];
    if (raw && name) out.push({ kind: 'workflow', name, sourcePath, raw });
    else
      diagnostics.push({
        code: 'WORKFLOW_INVALID',
        message: t('{0}: this workflow gives no name that can be read; not installed', [sourcePath]),
        path: sourcePath,
      });
  }
  return out;
}

/** Converts a plugin `mcpServers` block (Claude format) into MCP dependencies. */
function mcpFromPluginConfig(json: unknown, diagnostics: Diagnostic[]): McpDependency[] {
  if (json === null || typeof json !== 'object') return [];
  const root = json as Record<string, unknown>;
  const servers = (root.mcpServers ?? root) as Record<string, unknown>;
  if (servers === null || typeof servers !== 'object' || Array.isArray(servers)) return [];
  const out: McpDependency[] = [];
  for (const [name, value] of Object.entries(servers)) {
    if (value === null || typeof value !== 'object') continue;
    const s = value as Record<string, unknown>;
    const dep: McpDependency = { name, registry: false };
    if (typeof s.command === 'string') {
      dep.transport = 'stdio';
      dep.command = s.command;
      dep.args = Array.isArray(s.args) ? s.args.map(String) : [];
      if (s.env && typeof s.env === 'object')
        dep.env = Object.fromEntries(Object.entries(s.env).map(([k, v]) => [k, String(v)]));
    } else if (typeof s.url === 'string') {
      // Some plugins name a server the reader has to look for: an empty address helps no tool.
      if (!s.url.trim()) {
        diagnostics.push({
          code: 'MCP_ADDRESS_MISSING',
          message: t('MCP server "{0}": its author gives no address for it; not installed', [name]),
        });
        continue;
      }
      dep.transport = s.type === 'sse' ? 'sse' : 'http';
      dep.url = s.url;
      if (s.headers && typeof s.headers === 'object') {
        dep.headers = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k, String(v)]));
      }
    } else {
      continue;
    }
    out.push(dep);
  }
  return out;
}

/** Set by the tools themselves or by the system: nobody has to give them. */
const KNOWN_VARIABLE = /PLUGIN|^(?:HOME|PATH|PWD|USER|TMPDIR)$/;

/**
 * The values that only the user has, such as the address of their own server. A plugin of Claude Code
 * asks for them (`userConfig`), and only there is `${user_config.key}` replaced: everywhere else it
 * becomes an environment variable, with the default that the author gives. Whoever installs the plugin
 * is told what to set.
 */
function valuesToGive(mcp: McpDependency[], userConfig: unknown, diagnostics: Diagnostic[]): McpDependency[] {
  const asked = (userConfig ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const titles = new Map<string, string | undefined>();
  const services = mcp.map((m) => {
    /** `own`: the variable that the server itself reads, which is the best name for the one to set. */
    const named = (value: string, own?: string): string => {
      const out = value.replace(/\$\{user_config\.([A-Za-z0-9_-]+)\}/g, (whole, key: string) => {
        const variable = own && whole === value ? own : key.replace(/-/g, '_').toUpperCase();
        const { title, required, default: given } = asked[key] ?? {};
        if (required !== true && /^(?:string|number|boolean)$/.test(typeof given))
          return `\${${variable}:-${String(given).replace(/\}/g, '')}}`;
        titles.set(variable, typeof title === 'string' ? title.slice(0, 120) : undefined);
        return `\${${variable}}`;
      });
      for (const [, variable] of out.matchAll(/\$\{(?:env:)?([A-Z][A-Z0-9_]*)\}/g))
        if (!KNOWN_VARIABLE.test(variable!) && !titles.has(variable!)) titles.set(variable!, undefined);
      return out;
    };
    const dep: McpDependency = {
      ...m,
      ...(m.command === undefined ? {} : { command: named(m.command) }),
      ...(m.args ? { args: m.args.map((a) => named(a)) } : {}),
      ...(m.env ? { env: Object.fromEntries(Object.entries(m.env).map(([k, v]) => [k, named(v, k)])) } : {}),
      ...(m.url === undefined ? {} : { url: named(m.url) }),
      ...(m.headers
        ? { headers: Object.fromEntries(Object.entries(m.headers).map(([k, v]) => [k, named(v)])) }
        : {}),
    };
    return dep;
  });
  if (titles.size > 0)
    diagnostics.push({
      code: 'MCP_VALUE_NEEDED_NOTICE',
      message: t(
        'its services need what only you have: {0}. Set it as an environment variable of your computer, then restart your assistant.',
        [[...titles].map(([v, title]) => (title ? `${v} (${title})` : v)).join(', ')],
      ),
    });
  return services;
}

async function readJson(file: string): Promise<unknown | undefined> {
  if (!(await isFile(file))) return undefined;
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch {
    return undefined;
  }
}

function dedupeByName<T extends { name: string }>(items: T[], kind: string, diagnostics: Diagnostic[]): T[] {
  const seen = new Map<string, T>();
  for (const item of items) {
    if (seen.has(item.name)) {
      diagnostics.push({
        code: 'DUPLICATE_PRIMITIVE',
        message: t('{0} "{1}" is defined more than once; first definition kept', [kind, item.name]),
      });
    } else {
      seen.set(item.name, item);
    }
  }
  return [...seen.values()];
}

/**
 * Discovers the content of a package materialised on disk. The layout on
 * disk is authoritative, not the `type` field of the manifest (spec §8.1).
 */
export async function readPackage(dir: string, fallbackName: string): Promise<PackageContent> {
  if (!(await isDir(dir))) {
    throw new AhubError('PACKAGE_INVALID', t('package "{0}" is not a folder', [fallbackName]));
  }
  const diagnostics: Diagnostic[] = [];
  let manifest: Manifest | undefined;
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (existsSync(manifestPath) && (await isFile(manifestPath))) {
    if ((await lstat(manifestPath)).size > MAX_MANIFEST_BYTES)
      throw new AhubError(
        'PACKAGE_INVALID',
        t('{0}: larger than {1} KB', [`${fallbackName}/${MANIFEST_FILE}`, MAX_MANIFEST_BYTES / 1024]),
      );
    manifest = ManifestFile.parse(
      await readFile(manifestPath, 'utf8'),
      `${fallbackName}/${MANIFEST_FILE}`,
    ).manifest;
    diagnostics.push(...manifest.diagnostics);
  }

  const hasApmDir = await isDir(path.join(dir, '.apm'));
  const hasRootSkill = await isFile(path.join(dir, 'SKILL.md'));
  const claudePlugin = await readJson(path.join(dir, '.claude-plugin', 'plugin.json'));
  const rootPlugin = await readJson(path.join(dir, 'plugin.json'));
  const pluginJson = (claudePlugin ?? rootPlugin) as Record<string, unknown> | undefined;
  const isPlugin = pluginJson !== undefined || (await isDir(path.join(dir, '.claude-plugin')));
  const hasSkillsDir = await isDir(path.join(dir, 'skills'));

  const content: PackageContent = {
    layout: 'apm_package',
    packageType: 'apm_package',
    name: manifest?.name ?? fallbackName,
    skills: [],
    agents: [],
    prompts: [],
    instructions: [],
    hooks: [],
    workflows: [],
    mcp: [],
    sourceFiles: [],
    diagnostics,
  };
  if (manifest) content.manifest = manifest;
  if (manifest?.version) content.version = manifest.version;
  if (manifest?.description) content.description = manifest.description;
  if (manifest?.license) content.license = manifest.license;

  if (manifest || hasApmDir) {
    // APM package: an eligible `apm.yml` takes precedence over the plugin layout.
    content.layout = 'apm_package';
    content.skills.push(...(await readSkillsDir(dir, '.apm/skills', diagnostics)));
    content.agents.push(...(await readTextPrimitives(dir, '.apm/agents', 'agent', '.agent.md', diagnostics)));
    content.prompts.push(
      ...(await readTextPrimitives(dir, '.apm/prompts', 'prompt', '.prompt.md', diagnostics)),
    );
    content.instructions.push(
      ...(await readTextPrimitives(dir, '.apm/instructions', 'instruction', '.instructions.md', diagnostics)),
    );
    content.hooks.push(...(await readHooks(dir, ['.apm/hooks', 'hooks'], diagnostics)));
    if (manifest) content.mcp.push(...manifest.mcp);
    if (hasRootSkill) {
      const s = await readRootSkill(dir, content.name, diagnostics);
      if (s) content.skills.push(s);
    }
  } else if (hasRootSkill) {
    content.layout = 'skill_bundle';
    const s = await readRootSkill(dir, fallbackName, diagnostics);
    if (s) {
      content.skills.push(s);
      if (s.description) content.description = s.description;
    }
  } else if (isPlugin) {
    content.layout = 'plugin';
    if (typeof pluginJson?.name === 'string') content.name = pluginJson.name;
    if (typeof pluginJson?.version === 'string') content.version = pluginJson.version;
    if (typeof pluginJson?.description === 'string') content.description = pluginJson.description;
    if (typeof pluginJson?.license === 'string') content.license = pluginJson.license;
    // req-pr-006: a `skills` key, when present, replaces conventional discovery.
    if (pluginJson && 'skills' in pluginJson) {
      const declared = Array.isArray(pluginJson.skills) ? pluginJson.skills : [pluginJson.skills];
      for (const d of declared) {
        const rel = declaredPath(d);
        if (!rel) continue;
        const direct = await readSkill(path.join(dir, rel), path.posix.basename(rel), rel, diagnostics);
        if (direct) content.skills.push(direct);
        else content.skills.push(...(await readSkillsDir(dir, rel, diagnostics)));
      }
    } else {
      content.skills.push(...(await readSkillsDir(dir, 'skills', diagnostics)));
    }
    content.agents.push(...(await readTextPrimitives(dir, 'agents', 'agent', '.md', diagnostics)));
    content.prompts.push(...(await readTextPrimitives(dir, 'commands', 'prompt', '.md', diagnostics)));
    content.hooks.push(...(await readHooks(dir, ['hooks'], diagnostics, ['hooks.json'])));
    content.workflows.push(...(await readWorkflows(dir, pluginJson?.workflows, diagnostics)));
    const mcpJson =
      (await readJson(path.join(dir, '.mcp.json'))) ?? (await readJson(path.join(dir, 'mcp.json')));
    content.mcp.push(...mcpFromPluginConfig(mcpJson, diagnostics));
    if (pluginJson?.mcpServers && typeof pluginJson.mcpServers === 'object') {
      content.mcp.push(...mcpFromPluginConfig({ mcpServers: pluginJson.mcpServers }, diagnostics));
    }
    if (isEmpty(content)) {
      const choices = await readChoices(dir);
      // A marketplace of a single folder: that folder is the extension.
      const only = choices.length === 1 ? await folderIn(dir, choices[0]!) : undefined;
      if (only) return readPackage(only, fallbackName);
      if (choices.length > 0) content.choices = choices;
      else content.skills.push(...(await findSkills(dir, diagnostics)));
    }
  } else if (hasSkillsDir && (await readSkillsDir(dir, 'skills', [])).length > 0) {
    content.layout = 'skill_collection';
    content.skills.push(...(await readSkillsDir(dir, 'skills', diagnostics)));
  } else {
    content.hooks.push(...(await readHooks(dir, ['.apm/hooks', 'hooks'], diagnostics)));
    content.layout = 'hook_package';
    if (content.hooks.length === 0) {
      content.layout = 'skill_collection';
      content.skills.push(...(await findSkills(dir, diagnostics)));
    }
    if (isEmpty(content)) {
      throw new AhubError(
        'PACKAGE_INVALID',
        t(
          'no skill or other extension was found in "{0}" (looked for SKILL.md, skills/, apm.yml, .apm/, plugin.json and hooks/)',
          [fallbackName],
        ),
      );
    }
  }

  content.packageType = await packageTypeOf(dir, content, { hasApmDir, hasRootSkill, rootPlugin });

  content.skills = dedupeByName(content.skills, t('skill'), diagnostics);
  content.agents = dedupeByName(content.agents, t('agent'), diagnostics);
  content.prompts = dedupeByName(content.prompts, t('command'), diagnostics);
  content.instructions = dedupeByName(content.instructions, t('instruction'), diagnostics);
  content.workflows = dedupeByName(content.workflows, t('workflow'), diagnostics);
  content.mcp = valuesToGive(
    dedupeByName(content.mcp, t('MCP server'), diagnostics),
    pluginJson?.userConfig,
    diagnostics,
  );

  // Source files kept, for the security scan and the preview before installation.
  const seen = new Set<string>();
  const add = (relPath: string, bytes: Buffer, executable = false): void => {
    if (seen.has(relPath)) return;
    seen.add(relPath);
    content.sourceFiles.push({ relPath, bytes, executable });
  };
  if (existsSync(manifestPath) && (await isFile(manifestPath)))
    add(MANIFEST_FILE, await readFile(manifestPath));
  for (const s of content.skills) {
    for (const f of s.files)
      add(s.sourceDir === '.' ? f.relPath : `${s.sourceDir}/${f.relPath}`, f.bytes, f.executable);
  }
  for (const p of [...content.agents, ...content.prompts, ...content.instructions]) add(p.sourcePath, p.raw);
  for (const h of [...content.hooks, ...content.workflows]) add(h.sourcePath, h.raw);
  for (const extra of ['.mcp.json', 'mcp.json', '.claude-plugin/plugin.json', 'plugin.json']) {
    const p = path.join(dir, extra);
    if (content.layout === 'plugin' && (await isFile(p))) add(extra, await readFile(p));
  }
  const shared = await readShared(dir, content);
  if (shared) {
    content.shared = shared;
    for (const f of shared.files.values()) add(f.relPath, f.bytes, f.executable);
  }
  return content;
}

/**
 * A hash of the files that a package gives to read: it changes when the path or the text of one does.
 * The server of a private space and `ahub` both compute it, to be sure that they speak of the same content.
 */
export function contentFingerprint(files: ReadonlyArray<Pick<PkgFile, 'relPath' | 'bytes'>>): string {
  const hash = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.relPath < b.relPath ? -1 : 1)))
    hash.update(`${f.relPath}\0${f.bytes.length}\0`).update(f.bytes);
  return hash.digest('hex');
}

const AGENT_PLUGIN_SCHEMAS = 'https://agent-plugins.org/schemas/';

/**
 * The type the apm tool gives to the same folder: its order of precedence is not that of the
 * layouts above, and it only knows its own names.
 */
async function packageTypeOf(
  dir: string,
  content: PackageContent,
  found: { hasApmDir: boolean; hasRootSkill: boolean; rootPlugin: unknown },
): Promise<PackageType> {
  const { manifest } = content;
  const nested = await readdir(path.join(dir, 'skills'), { withFileTypes: true }).catch(() => []);
  const nestedSkills = nested.some(
    (e) => e.isDirectory() && existsSync(path.join(dir, 'skills', e.name, 'SKILL.md')),
  );
  if (manifest && (found.hasApmDir || manifest.apm.length + manifest.mcp.length > 0)) {
    if (found.hasRootSkill) return 'hybrid';
    return nestedSkills ? 'skill_bundle' : 'apm_package';
  }
  const schema = (found.rootPlugin as { $schema?: unknown } | undefined)?.$schema;
  if (typeof schema === 'string' && schema.startsWith(AGENT_PLUGIN_SCHEMAS)) return 'agent_plugin';
  if (await isDir(path.join(dir, '.claude-plugin'))) return 'marketplace_plugin';
  for (const folder of ['', '.github/plugin', '.cursor-plugin', '.codex-plugin'])
    if (await isFile(path.join(dir, folder, 'plugin.json'))) return 'marketplace_plugin';
  if (found.hasRootSkill) return manifest ? 'hybrid' : 'claude_skill';
  if (nestedSkills || content.layout === 'skill_collection') return 'skill_bundle';
  return content.layout === 'hook_package' ? 'hook_package' : 'apm_package';
}

async function readRootSkill(
  dir: string,
  name: string,
  diagnostics: Diagnostic[],
): Promise<SkillPrimitive | undefined> {
  // The name of the root skill comes from its front matter if it is valid, otherwise from the name of the package.
  const md = await readFile(path.join(dir, 'SKILL.md'), 'utf8');
  const { frontmatter } = splitFrontmatter(md, 'SKILL.md');
  const fmName =
    typeof frontmatter?.name === 'string' && SKILL_NAME_RE.test(frontmatter.name)
      ? frontmatter.name
      : undefined;
  const skillName = fmName ?? name.split('/').pop()!;
  return readSkill(dir, skillName, '.', diagnostics);
}

/** Whether a connection leads to an online service, rather than to a program run on the computer. */
export const isOnline = (m: McpDependency): boolean => m.registry === false && m.transport !== 'stdio';

/**
 * The content without the online services it would connect, and their names. A package that is
 * nothing but a connection keeps it: that is what it was installed for.
 */
export function withoutConnections(content: PackageContent): { content: PackageContent; left: string[] } {
  const others =
    content.skills.length +
    content.agents.length +
    content.prompts.length +
    content.instructions.length +
    content.hooks.length;
  const left = content.mcp.filter(isOnline).map((m) => m.name);
  if (others === 0 || left.length === 0) return { content, left: [] };
  return { content: { ...content, mcp: content.mcp.filter((m) => !isOnline(m)) }, left };
}

/** Serialisable summary of the content of a package (without the bytes). */
export interface PackageSummary {
  layout: PackageLayout;
  name: string;
  version?: string;
  description?: string;
  license?: string;
  /** Targets declared by the package's manifest, if it declares any. */
  declaredTargets?: string[];
  skills: Array<{ name: string; description?: string; files: string[] }>;
  agents: string[];
  commands: string[];
  instructions: string[];
  /** `notInstalled`: what is left out for every tool, since it starts a script of the package by itself. */
  hooks: Array<{ name: string; events: string[]; notInstalled?: 'all' | 'some' }>;
  /** Scripts that chain its agents: only Claude Code runs them. */
  workflows: string[];
  mcpServers: Array<{ name: string; transport?: string; command?: string; args?: string[]; url?: string }>;
  /** Scripts among the files, by path: the assistant may run them during a task, never the installation. */
  scripts: string[];
  /**
   * Tools for which an installation writes something (files or configuration entries), as computed
   * by the adapters. Set by the inspection functions; absent from the summaries of an installation.
   */
  deployableTargets?: string[];
}

export function summarizePackage(content: PackageContent): PackageSummary {
  const summary: PackageSummary = {
    layout: content.layout,
    name: content.name,
    skills: content.skills.map((s) => {
      const o: { name: string; description?: string; files: string[] } = {
        name: s.name,
        files: s.files.map((f) => f.relPath),
      };
      if (s.description) o.description = s.description;
      return o;
    }),
    agents: content.agents.map((a) => a.name),
    commands: content.prompts.map((p) => p.name),
    instructions: content.instructions.map((i) => i.name),
    hooks: content.hooks.map((h) => {
      const notInstalled = hookLeftOut(h);
      return { name: h.name, events: Object.keys(h.events), ...(notInstalled ? { notInstalled } : {}) };
    }),
    workflows: content.workflows.map((w) => w.name),
    mcpServers: content.mcp.map((m) => {
      const o: PackageSummary['mcpServers'][number] = { name: m.name };
      if (m.transport) o.transport = m.transport;
      if (m.command) o.command = m.command;
      if (m.args) o.args = m.args;
      if (m.url) o.url = m.url;
      return o;
    }),
    scripts: packageScripts(content),
  };
  if (content.version) summary.version = content.version;
  if (content.description) summary.description = content.description;
  if (content.license) summary.license = content.license;
  if (content.manifest?.targets) summary.declaredTargets = content.manifest.targets;
  return summary;
}
