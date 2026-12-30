import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { ADAPTERS } from './adapters/index.js';
import type { Scope } from './adapters/types.js';
import { type DepRef, isLocalPathString, parseDepString } from './depref.js';
import { AhubError, type Diagnostic } from './errors.js';
import { t } from './i18n.js';
import { entryIdentity, type LockEntry, type Lockfile } from './lockfile.js';
import { SUPPORTED_TARGETS, type Target, TARGET_LABELS } from './manifest.js';
import type { PackageContent } from './package.js';
import { type InstallRequest, loadLock, type ProjectContext } from './project.js';
import { splitFrontmatter } from './yaml.js';

/**
 * The skills found in the folders of each tool, whether ahub installed them or the user wrote them,
 * and how to copy them from one tool to another.
 */

/**
 * Folders a tool also reads, on top of the ones ahub writes in, according to its documentation
 * (checked on 22 December 2026). Only what is documented for every form of the tool is listed:
 * a skill copied for nothing is harmless, a skill said to be there and not read is not.
 */
const ALSO_READ: Partial<Record<Target, Partial<Record<Scope, string[]>>>> = {
  cursor: { project: ['.claude/skills', '.codex/skills'], user: ['.claude/skills', '.codex/skills'] },
  opencode: { project: ['.claude/skills'], user: ['.claude/skills'] },
  antigravity: { user: ['.gemini/config/skills'] },
};

const PROBE: PackageContent = {
  layout: 'skill_bundle',
  packageType: 'claude_skill',
  name: 'probe',
  skills: [
    {
      kind: 'skill',
      name: 'probe',
      sourceDir: '.',
      files: [{ relPath: 'SKILL.md', bytes: Buffer.from(''), executable: false }],
    },
  ],
  agents: [],
  prompts: [],
  instructions: [],
  hooks: [],
  workflows: [],
  mcp: [],
  sourceFiles: [],
  diagnostics: [],
};

/** Folders a tool reads its skills from, relative to the root of the scope; its own folder first. */
export function skillFolders(target: Target, scope: Scope): string[] {
  const written = [true, false].map((legacySkillPaths) => {
    const [file] = ADAPTERS[target](PROBE, { scope, packageSlug: 'probe', legacySkillPaths }).files;
    return file ? path.posix.dirname(path.posix.dirname(file.path)) : '';
  });
  return [...new Set([...written, ...(ALSO_READ[target]?.[scope] ?? [])])].filter(Boolean);
}

export interface SkillCopy {
  /** Folder of this copy, relative to the root of the scope: `.claude/skills/pdf`. */
  path: string;
  /** Tools that read it there. */
  targets: Target[];
  /** Identity of the direct dependency that brought it; absent for a skill of the user's own. */
  package?: string;
}

export interface FoundSkill {
  name: string;
  description?: string;
  /** Tools that have this skill, from any of its copies. */
  targets: Target[];
  copies: SkillCopy[];
}

/** The direct dependency a locked package comes from: itself, or the one that brought it in. */
function directOf(entry: LockEntry, lock: Lockfile): LockEntry {
  let current = entry;
  for (let i = 0; i < 50 && (current.depth ?? 1) > 1 && current.resolved_by; i++) {
    // The apm tool leaves out the host of GitHub.
    const by = current.resolved_by;
    const parent = lock.dependencies.find((e) => [by, `github.com/${by}`].includes(entryIdentity(e)));
    if (!parent) break;
    current = parent;
  }
  return current;
}

async function describeSkill(file: string): Promise<string | undefined> {
  const { frontmatter } = splitFrontmatter((await readFile(file, 'utf8')).slice(0, 64 * 1024), 'SKILL.md');
  const d = frontmatter?.description;
  return typeof d === 'string' && d.trim() ? d.trim().slice(0, 1024) : undefined;
}

/** Every skill in the folders of the supported tools, by name. Nothing is written. */
export async function listSkills(ctx: ProjectContext): Promise<FoundSkill[]> {
  const lock = await loadLock(ctx);
  const owners = new Map<string, string>();
  for (const e of lock?.dependencies ?? [])
    for (const f of e.deployed_files ?? [])
      if (f.endsWith('/SKILL.md') && !owners.has(f)) owners.set(f, entryIdentity(directOf(e, lock!)));

  const readers = new Map<string, Target[]>();
  for (const target of SUPPORTED_TARGETS)
    for (const folder of skillFolders(target, ctx.scope))
      readers.set(folder, [...(readers.get(folder) ?? []), target]);

  const found = new Map<string, FoundSkill>();
  for (const [folder, targets] of readers) {
    const dir = path.join(ctx.root, ...folder.split('/'));
    let names: string[];
    try {
      names = (await readdir(dir)).sort();
    } catch {
      continue; // the tool has no skill here
    }
    for (const name of names) {
      const file = path.join(dir, name, 'SKILL.md');
      try {
        if (name.startsWith('.') || !(await stat(file)).isFile()) continue;
      } catch {
        continue;
      }
      const skill = found.get(name) ?? { name, targets: [], copies: [] };
      const description = skill.description ?? (await describeSkill(file).catch(() => undefined));
      if (description) skill.description = description;
      const owner = owners.get(`${folder}/${name}/SKILL.md`);
      skill.copies.push({ path: `${folder}/${name}`, targets, ...(owner ? { package: owner } : {}) });
      skill.targets = SUPPORTED_TARGETS.filter((x) => skill.targets.includes(x) || targets.includes(x));
      found.set(name, skill);
    }
  }
  return [...found.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

/** The folder of a skill as a local dependency: `~/…` for the user, `./…` in a project. */
async function localDependency(ctx: ProjectContext, rel: string): Promise<DepRef | undefined> {
  const abs = path.join(ctx.root, ...rel.split('/'));
  // A linked folder is read where it really is: ahub follows no symbolic link.
  const real = await realpath(abs);
  const root = await realpath(ctx.root);
  const inside = real === abs ? rel : path.relative(root, real).split(path.sep).join('/');
  const outside = inside.startsWith('..') || path.isAbsolute(inside);
  const local =
    ctx.scope === 'user'
      ? outside
        ? real.split(path.sep).join('/')
        : `~/${inside}`
      : path.isAbsolute(inside)
        ? real.split(path.sep).join('/')
        : outside
          ? inside
          : `./${inside}`;
  if (!isLocalPathString(local)) return undefined;
  try {
    return parseDepString(local);
  } catch {
    return undefined; // characters a manifest cannot hold (spaces, accents…)
  }
}

export interface CopyRequest {
  from: Target;
  to: Target[];
  /** Names of the skills; every skill of `from` when absent. */
  skills?: string[];
}

export interface CopyPlan {
  /** What to install; `give` is empty when there is nothing to copy. */
  request: InstallRequest & { give: NonNullable<InstallRequest['give']> };
  /** Skills left out, and why: already there, or a name that cannot be written in the manifest. */
  notices: Diagnostic[];
}

/**
 * Prepares the copy of skills from one tool to others. A skill that ahub installed gains the tools
 * (with the rest of its package); one of the user's own becomes a local dependency, deployed to
 * these tools only: the original is never changed, and `update` copies its later changes.
 */
export async function planCopy(ctx: ProjectContext, req: CopyRequest): Promise<CopyPlan> {
  const to = [...new Set(req.to)].filter((x) => x !== req.from);
  const label = (x: Target): string => TARGET_LABELS[x];
  if (to.length === 0)
    throw new AhubError('USAGE', t('choose another tool than {0} to copy its skills to', [label(req.from)]));
  const available = (await listSkills(ctx)).filter((s) => s.targets.includes(req.from));
  if (available.length === 0)
    throw new AhubError('NOT_FOUND', t('no skill found for {0}', [label(req.from)]));
  const wanted = req.skills?.length ? [...new Set(req.skills)] : undefined;
  const unknown = wanted?.filter((name) => !available.some((s) => s.name === name)) ?? [];
  if (unknown.length > 0)
    throw new AhubError(
      'NOT_FOUND',
      t('no skill "{0}" for {1}. Available: {2}.', [
        unknown.join('", "'),
        label(req.from),
        available.map((s) => s.name).join(', '),
      ]),
    );

  const own = skillFolders(req.from, ctx.scope);
  const give: CopyPlan['request']['give'] = [];
  const present = new Map<Target, string[]>();
  const unsupported: string[] = [];
  for (const skill of available) {
    if (wanted && !wanted.includes(skill.name)) continue;
    for (const x of to.filter((y) => skill.targets.includes(y)))
      present.set(x, [...(present.get(x) ?? []), skill.name]);
    const targets = to.filter((x) => !skill.targets.includes(x));
    if (targets.length === 0) continue;
    const copies = skill.copies
      .filter((c) => c.targets.includes(req.from))
      .sort((a, b) => own.indexOf(path.posix.dirname(a.path)) - own.indexOf(path.posix.dirname(b.path)));
    const managed = copies.find((c) => c.package);
    const dependency = managed ? managed.package : await localDependency(ctx, copies[0]!.path);
    if (dependency) give.push({ dependency, targets });
    else unsupported.push(skill.name);
  }

  const notices: Diagnostic[] = [...present].map(([x, names]) => ({
    code: 'SKILL_ALREADY_THERE_NOTICE',
    message: t('{0} already has: {1}. Nothing to copy.', [label(x), names.join(', ')]),
  }));
  if (unsupported.length > 0)
    notices.push({
      code: 'SKILL_PATH_UNSUPPORTED',
      message: t('not copied, the path of the folder has characters a manifest cannot hold: {0}', [
        unsupported.join(', '),
      ]),
    });
  const request: CopyPlan['request'] = { give };
  if (!existsSync(ctx.manifestPath))
    request.initName = ctx.scope === 'user' ? 'global' : path.basename(ctx.root);
  return { request, notices };
}
