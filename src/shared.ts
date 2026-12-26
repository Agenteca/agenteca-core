import { lstat, readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { FileOp, Scope } from './adapters/types.js';
import { isScript } from './changes.js';
import type { Target } from './manifest.js';
import type { PackageContent, PkgFile, SkillPrimitive, TextPrimitive } from './package.js';

/**
 * Files that the texts of a package name and that no tool reads by itself: `../../CONNECTORS.md` from
 * a skill, `${CLAUDE_PLUGIN_ROOT}/scripts/report.py` from a command. Copied alone, the skill or the
 * command would lead nowhere. They are installed once per package, at the same place under
 * `.agents/shared/<package>/`, for all its tools, and the texts name them there.
 */
export const SHARED_FOLDER = '.agents/shared';

interface Reference {
  /** What it names, from the root of the package. */
  path: string;
  /** `file`: written from the file that names it; `root`: from the root of the package. */
  from: 'file' | 'root';
}

export interface SharedFiles {
  /** By file and by text, as written in it. */
  references: Map<string, Reference>;
  files: Map<string, PkgFile>;
  /** What each file, or folder that is named, brings along. */
  needs: Map<string, string[]>;
  /** License that covers them, placed at the root of the shared folder. */
  license?: PkgFile;
}

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_FOLDER_FILES = 200;
/** Files that a script may name without using them. */
const NOT_USED = /(^|\/)(tests?|\.[^/]+)\/|(^|\/)(README|CHANGELOG)[^/]*$/i;
const REFERENCE =
  /\$(?:\{[A-Z_]*PLUGIN_ROOT\}|[A-Z_]*PLUGIN_ROOT(?![A-Z_]))\/([\w@./-]*[\w@/-])|(?<![\w@./~}-])((?:\.\.?\/)+[\w@./-]*[\w@-])/g;
/** A file named from the folder of the text: `notes.md` in backquotes, or the target of a link. */
const NEIGHBOUR = /[`(]([\w@][\w@./-]*\.\w+)(?=[`)#])/g;

const isText = (file: string): boolean => /\.(md|mdc|txt)$/i.test(file);
const within = (dir: string, file: string): boolean =>
  dir === '.' || file === dir || file.startsWith(`${dir}/`);
const key = (file: string, text: string): string => `${file}\0${text}`;

/** A path of the package, without ever going through a symbolic link. */
async function kindOf(dir: string, rel: string): Promise<'file' | 'folder' | undefined> {
  const segments = rel.split('/');
  let current = dir;
  for (const [i, segment] of segments.entries()) {
    if (segment === '.git' || segment === 'node_modules') return undefined;
    current = path.join(current, segment);
    const st = await lstat(current).catch(() => undefined);
    if (st?.isDirectory()) continue;
    return st?.isFile() && i === segments.length - 1 && st.size <= MAX_BYTES ? 'file' : undefined;
  }
  return 'folder';
}

async function filesIn(dir: string, rel: string, out: string[] = []): Promise<string[]> {
  const entries = await readdir(path.join(dir, rel), { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (out.length >= MAX_FOLDER_FILES) break;
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const child = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) await filesIn(dir, child, out);
    else if (e.isFile() && (await kindOf(dir, child)) === 'file') out.push(child);
  }
  return out;
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Whether a script uses another file: it gives its name, or imports it from its own folder. */
function uses(script: string, source: string, file: string): boolean {
  const base = path.posix.basename(file);
  if (new RegExp(`(?<![\\w.-])${escaped(base)}(?![\\w-])`).test(source)) return true;
  if (path.posix.dirname(file) !== path.posix.dirname(script)) return false;
  const stem = escaped(base.replace(/\.[^.]+$/, ''));
  if (script.endsWith('.py') && file.endsWith('.py'))
    return new RegExp(`^\\s*(?:from|import)\\s+\\.?${stem}\\b`, 'm').test(source);
  return /\.[cm]?[jt]s$/.test(script) && new RegExp(`['"]\\./${stem}['"]`).test(source);
}

/** The texts of a package that an assistant reads, with the skill they belong to. */
function texts(content: PackageContent): Array<{ file: string; text: string; skill?: SkillPrimitive }> {
  return [
    ...content.skills.flatMap((skill) =>
      skill.files
        .filter((f) => isText(f.relPath))
        .map((f) => ({
          file: path.posix.join(skill.sourceDir, f.relPath),
          text: f.bytes.toString('utf8'),
          skill,
        })),
    ),
    ...[...content.agents, ...content.prompts, ...content.instructions].map((p) => ({
      file: p.sourcePath,
      text: p.raw.toString('utf8'),
    })),
  ];
}

/** Finds the files that the texts of a package name outside what is installed. */
export async function readShared(dir: string, content: PackageContent): Promise<SharedFiles | undefined> {
  const shared: SharedFiles = { references: new Map(), files: new Map(), needs: new Map() };
  const inSkill = (file: string): SkillPrimitive | undefined =>
    content.skills.find((s) => within(s.sourceDir, file));
  let all: string[] | undefined;

  const take = async (file: string): Promise<void> => {
    if (shared.files.has(file) || inSkill(file)) return;
    const abs = path.join(dir, ...file.split('/'));
    const executable = ((await lstat(abs)).mode & 0o111) !== 0;
    const bytes = await readFile(abs);
    shared.files.set(file, { relPath: file, bytes, executable });
    if (isText(file)) {
      const text = bytes.toString('utf8');
      await follow(file, text);
      // Its neighbours stay beside it: nothing to write, only to bring along.
      for (const [, beside] of text.matchAll(NEIGHBOUR)) {
        const named = path.posix.join(path.posix.dirname(file), beside!);
        if (named.startsWith('..') || inSkill(named) || (await kindOf(dir, named)) !== 'file') continue;
        shared.needs.get(file)!.push(named);
        await take(named);
      }
    } else if (isScript(file)) {
      all ??= (await filesIn(dir, '')).filter((f) => !NOT_USED.test(f) && !inSkill(f));
      const source = bytes.toString('utf8');
      const used = all.filter((f) => f !== file && uses(file, source, f));
      shared.needs.set(file, used);
      for (const f of used) await take(f);
    }
  };

  const follow = async (file: string, text: string, skill?: SkillPrimitive): Promise<void> => {
    const needs = new Set<string>();
    for (const [match, fromRoot, fromFile] of text.matchAll(REFERENCE)) {
      const named = path.posix
        .normalize(fromRoot ?? path.posix.join(path.posix.dirname(file), fromFile!))
        .replace(/\/$/, '');
      if (named === '.' || named.startsWith('..') || path.posix.isAbsolute(named)) continue;
      if (fromFile) {
        // Already right once installed: in the same skill, or in one that stays next to it.
        const other = inSkill(named);
        const beside = (s: SkillPrimitive): string => path.posix.dirname(s.sourceDir);
        if (skill && (other === skill || (other && beside(other) === beside(skill)))) continue;
      }
      const kind = await kindOf(dir, named);
      if (!kind || (kind === 'folder' && fromFile)) continue;
      shared.references.set(key(file, match), { path: named, from: fromRoot ? 'root' : 'file' });
      needs.add(named);
      if (kind === 'file') await take(named);
      else if (!inSkill(named)) {
        const files = await filesIn(dir, named);
        shared.needs.set(named, files);
        for (const f of files) await take(f);
      }
    }
    shared.needs.set(file, [...needs]);
  };

  for (const { file, text, skill } of texts(content)) await follow(file, text, skill);
  return shared.references.size > 0 ? shared : undefined;
}

const MARK = /ahub-reference-(\d+)-/g;

/**
 * A copy of the package where each of these references is a mark that every tool leaves as it is,
 * whatever the format of its files. `placeShared` then writes the right path in each file.
 */
export function markShared(content: PackageContent): { content: PackageContent; marks: MarkedReference[] } {
  const marks: MarkedReference[] = [];
  const shared = content.shared;
  if (!shared) return { content, marks };
  const mark = (file: string, text: string): string =>
    text.replace(REFERENCE, (match) => {
      const reference = shared.references.get(key(file, match));
      if (!reference) return match;
      marks.push({ ...reference, text: match });
      return `ahub-reference-${marks.length - 1}-`;
    });
  const markBytes = (file: string, bytes: Buffer): Buffer => {
    const text = bytes.toString('utf8');
    const marked = mark(file, text);
    return marked === text ? bytes : Buffer.from(marked, 'utf8');
  };
  const markText = (p: TextPrimitive): TextPrimitive => ({
    ...p,
    body: mark(p.sourcePath, p.body),
    raw: markBytes(p.sourcePath, p.raw),
  });
  return {
    marks,
    content: {
      ...content,
      skills: content.skills.map((s) => ({
        ...s,
        files: s.files.map((f) =>
          isText(f.relPath)
            ? { ...f, bytes: markBytes(path.posix.join(s.sourceDir, f.relPath), f.bytes) }
            : f,
        ),
      })),
      agents: content.agents.map(markText),
      prompts: content.prompts.map(markText),
      instructions: content.instructions.map(markText),
    },
  };
}

export interface MarkedReference extends Reference {
  text: string;
}

/**
 * Writes the paths in the files of a package, for all its tools, and returns the shared files that
 * they name. `folder` is the name of the package under `.agents/shared`.
 */
export function placeShared(
  content: PackageContent,
  marks: MarkedReference[],
  ops: FileOp[],
  folder: string,
  scope: Scope,
): FileOp[] {
  const shared = content.shared;
  if (!shared || marks.length === 0) return [];
  const root = `${SHARED_FOLDER}/${folder}`;

  /** Where a path of the package is once installed; undefined when it is in a skill left out. */
  const placeOf = (named: string, target?: Target): string | undefined => {
    const skill = content.skills.find((s) => within(s.sourceDir, named));
    if (!skill) return `${root}/${named}`;
    const main = ops.find(
      (op) =>
        op.primitive === 'skill' &&
        (!target || op.target === target) &&
        op.path.endsWith(`/${skill.name}/SKILL.md`),
    );
    return (
      main && path.posix.join(path.posix.dirname(main.path), path.posix.relative(skill.sourceDir, named))
    );
  };
  const write = (ref: MarkedReference, file: string, target?: Target): string => {
    const place = placeOf(ref.path, target);
    if (!place) return ref.text;
    const end = ref.text.endsWith('/') ? '/' : '';
    if (ref.from === 'file') return path.posix.relative(path.posix.dirname(file), place) + end;
    return (scope === 'user' ? `$HOME/${place}` : place) + end;
  };

  const wanted = new Map<string, { target: Target; primitive: FileOp['primitive'] }[]>();
  const want = (named: string, by: { target: Target; primitive: FileOp['primitive'] }): void => {
    const users = wanted.get(named) ?? [];
    if (users.some((u) => u.target === by.target)) return;
    wanted.set(named, [...users, by]);
    for (const next of shared.needs.get(named) ?? []) want(next, by);
  };
  for (const op of ops) {
    if (!op.bytes.includes('ahub-reference-')) continue;
    op.bytes = Buffer.from(
      op.bytes.toString('utf8').replace(MARK, (whole, n: string) => {
        const ref = marks[Number(n)];
        if (!ref) return whole;
        want(ref.path, { target: op.target, primitive: op.primitive });
        return write(ref, op.path, op.target);
      }),
      'utf8',
    );
  }

  const out: FileOp[] = [];
  const { license } = shared;
  if (license && !shared.files.has(license.relPath)) {
    const users = [...wanted].filter(([named]) => shared.files.has(named)).flatMap(([, u]) => u);
    for (const target of new Set(users.map((u) => u.target)))
      out.push({
        path: `${root}/${license.relPath}`,
        bytes: license.bytes,
        primitive: users.find((u) => u.target === target)!.primitive,
        target,
      });
  }
  for (const [named, users] of wanted) {
    const file = shared.files.get(named);
    if (!file) continue; // a folder, or a file of a skill
    const place = `${root}/${named}`;
    let bytes = file.bytes;
    if (isText(named)) {
      const text = bytes.toString('utf8');
      const written = text.replace(REFERENCE, (match) => {
        const reference = shared.references.get(key(named, match));
        return reference ? write({ ...reference, text: match }, place) : match;
      });
      if (written !== text) bytes = Buffer.from(written, 'utf8');
    }
    for (const { target, primitive } of users)
      out.push({ path: place, bytes, primitive, target, ...(file.executable ? { executable: true } : {}) });
  }
  return out;
}
