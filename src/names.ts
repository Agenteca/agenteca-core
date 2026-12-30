import path from 'node:path';
import type { FileOp } from './adapters/types.js';
import type { PackageContent, TextPrimitive } from './package.js';
import { SHARED_FOLDER } from './shared.js';
import { splitFrontmatter } from './yaml.js';

/**
 * Two packages may each bring a skill named `setup`. In the folders of a tool they would be the same
 * file: the first one installed keeps its name, that of the other becomes `<package>-setup`, for all
 * its tools, with what its texts say of it. The names given are kept in the lockfile, so that nothing
 * changes name afterwards, nor on another computer.
 */
export type NameGroup = 'skills' | 'agents' | 'rules';
/** Name in the package → name once installed. A command and a skill are called the same way: one group. */
export type GivenNames = Partial<Record<NameGroup, Record<string, string>>>;

/** Longest name of the Agent Skills standard. */
const MAX_NAME = 64;

const slugOf = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

const primitives = (content: PackageContent): Record<NameGroup, Array<{ name: string }>> => ({
  skills: [...content.skills, ...content.prompts],
  agents: content.agents,
  rules: content.instructions,
});

const GROUPS: NameGroup[] = ['skills', 'agents', 'rules'];

/** The other names that something may take, the preferred one first. */
function otherNames(name: string, content: PackageContent, owner: string | undefined): string[] {
  const pkg = slugOf(content.name);
  const by = slugOf(owner ?? '');
  const already = name === pkg || name.startsWith(`${pkg}-`);
  const prefixes = (already ? [by] : [pkg, by && `${by}-${pkg}`]).filter(Boolean);
  const fit = (prefix: string, end = ''): string => {
    const start = prefix.slice(0, Math.max(0, MAX_NAME - 1 - name.length - end.length)).replace(/-+$/, '');
    return (start ? `${start}-${name}` : name.slice(0, MAX_NAME - end.length)) + end;
  };
  const numbered = [2, 3, 4, 5, 6, 7, 8, 9].map((n) => fit(prefixes[0] ?? '', `-${n}`));
  const taken = new Set(Object.values(primitives(content)).flatMap((list) => list.map((p) => p.name)));
  return [...new Set([...prefixes.map((p) => fit(p)), ...numbered])].filter((n) => !taken.has(n));
}

/** The names of the lockfile that still stand: it may come from someone else, so only those ahub gives. */
export function keptNames(recorded: unknown, content: PackageContent, owner?: string): GivenNames {
  const kept: GivenNames = {};
  if (typeof recorded !== 'object' || recorded === null) return kept;
  const here = primitives(content);
  for (const group of GROUPS) {
    const names = (recorded as Record<string, unknown>)[group];
    if (typeof names !== 'object' || names === null) continue;
    for (const [name, given] of Object.entries(names))
      if (
        here[group].some((p) => p.name === name) &&
        otherNames(name, content, owner).includes(String(given))
      )
        (kept[group] ??= {})[name] = String(given);
  }
  return kept;
}

/** Writes the name in the front matter, where the standard wants that of the folder. */
function withName(bytes: Buffer, name: string): Buffer {
  const text = bytes.toString('utf8');
  const head = /^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---/.exec(text)?.[0];
  if (!head) return bytes;
  const written = head.replace(/^name:.*$/m, `name: ${name}`) + text.slice(head.length);
  return splitFrontmatter(written, 'SKILL.md').frontmatter?.name === name
    ? Buffer.from(written, 'utf8')
    : bytes;
}

/** The package with the names given to what it brings. Its texts still have the names it wrote. */
export function withNames(content: PackageContent, given: GivenNames): PackageContent {
  const rename =
    (group: NameGroup) =>
    <T extends TextPrimitive>(p: T): T => {
      const name = given[group]?.[p.name];
      return name ? { ...p, name, raw: withName(p.raw, name) } : p;
    };
  return {
    ...content,
    skills: content.skills.map((s) => {
      const name = given.skills?.[s.name];
      if (!name) return s;
      const files = s.files.map((f) =>
        f.relPath === 'SKILL.md' ? { ...f, bytes: withName(f.bytes, name) } : f,
      );
      return { ...s, name, files };
    }),
    prompts: content.prompts.map(rename('skills')),
    agents: content.agents.map(rename('agents')),
    instructions: content.instructions.map(rename('rules')),
  };
}

const escaped = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The folder of a skill, and its name, in the path of an installed file. */
function skillFolder(file: string): { folder: string; name: string } | undefined {
  if (file.startsWith(`${SHARED_FOLDER}/`)) return undefined;
  const [, folder, name] = /^((?:[^/]+\/)*?skills)\/([^/]+)\//.exec(file) ?? [];
  return folder && name ? { folder, name } : undefined;
}

/**
 * What the texts of a package say of something that has another name once installed: its command
 * (`/setup`, `/kit:setup`), its path, or its name given as one. A word of a sentence stays as it is.
 */
function mentions(
  text: string,
  { file, files, pkg }: { file: string; files: string[]; pkg: string },
  { group, name, to }: { group: NameGroup; name: string; to: string },
): string {
  const from = path.posix.dirname(file);
  // Nothing of this package has the former name any more: a path that leads somewhere is right.
  const leads = (written: string): boolean => {
    const places = [path.posix.join(from, written), written.replace(/^\$HOME\//, '')];
    return files.some((f) =>
      places.some((place) => f === place || f.startsWith(`${place}/`) || f.startsWith(`${place}.`)),
    );
  };
  const n = escaped(name);
  const where = group === 'agents' ? 'agents' : '(?:skills|commands)';
  const noun = group === 'agents' ? '(?:sub-?)?agents?' : '(?:skills?|commands?)';
  let out = text
    .replace(new RegExp(`(?<![\\w-])${escaped(pkg)}:${n}(?![\\w-])`, 'g'), to)
    .replace(new RegExp(`(?<![\\w./:-])(\`?)${n}(?=\\1 ${noun}\\b)`, 'g'), `$1${to}`)
    .replace(new RegExp(`[^\\s\`"'()<>]*\\b${where}/${n}(?=[/\`"')\\s]|\\.\\w|$)`, 'g'), (whole) =>
      whole.includes('://') || leads(whole) ? whole : whole.slice(0, -name.length) + to,
    );
  // `call-prep` is a name; `forecast` may be anything.
  if (name.includes('-')) out = out.replaceAll(`\`${name}\``, `\`${to}\``);
  if (group === 'agents')
    return out.replace(
      new RegExp(`((?:^|[\\s\`"'(])@|\\b(?:agent|subagent_type)["']?[:=] ?["']?)${n}(?![\\w-])`, 'gm'),
      `$1${to}`,
    );
  const folder = skillFolder(file)?.folder;
  return out
    .replace(new RegExp(`(?<=^|[\\s\`"'([*|,“«])/${n}(?![\\w/-]|\\.\\w)`, 'gm'), `/${to}`)
    .replace(new RegExp(`(?<![\\w./-])((?:\\.\\./)+)${n}(?=/)`, 'g'), (whole, up: string) =>
      folder && path.posix.join(from, up, name) === `${folder}/${name}` ? up + to : whole,
    );
}

/**
 * A plugin calls what it brings `<plugin>:<name>`. Its parts are installed one by one, without the
 * plugin: an assistant only knows them by their name, and does not find the other one.
 */
function withoutPrefix(text: string, content: PackageContent, given: GivenNames, script: boolean): string {
  if (!text.includes(`${content.name}:`)) return text;
  // The only thing that keeps its prefix, see the Claude Code adapter.
  const workflows = new Set(content.workflows.map((w) => w.name));
  const { skills, agents } = primitives(content);
  const names = new Map<string, string>();
  const add = (group: NameGroup, list: Array<{ name: string }>): void => {
    for (const { name } of list)
      if (!workflows.has(name) && !names.has(name)) names.set(name, given[group]?.[name] ?? name);
  };
  // A script of a workflow only starts agents.
  if (script) add('agents', agents);
  add('skills', skills);
  add('agents', agents);
  return text.replace(
    new RegExp(`(?<![\\w.:-]|[\\w.:/-]/)${escaped(content.name)}:([\\w.-]*\\w)(?![\\w/-]|:\\w)`, 'g'),
    (whole, name: string) => names.get(name) ?? whole,
  );
}

/** Puts the names given to what a package brings in the texts it installs. */
export function writeNames(files: FileOp[], content: PackageContent, given: GivenNames): void {
  const isWorkflow = (op: FileOp): boolean =>
    op.primitive === 'workflow' ||
    (op.path.startsWith(`${SHARED_FOLDER}/`) &&
      content.workflows.some((w) => op.path.endsWith(`/${w.sourcePath}`)));
  const names = (['skills', 'agents'] as const).flatMap((group) =>
    Object.entries(given[group] ?? {}).map(([name, to]) => ({ group, name, to })),
  );
  const paths = files.map((f) => f.path);
  for (const op of files) {
    const script = isWorkflow(op);
    if (!script && !/\.(md|mdc|txt|toml)$/i.test(op.path)) continue;
    const text = op.bytes.toString('utf8');
    const at = { file: op.path, files: paths, pkg: content.name };
    const renamed = script ? text : names.reduce((s, x) => mentions(s, at, x), text);
    const written = withoutPrefix(renamed, content, given, script);
    if (written !== text) op.bytes = Buffer.from(written, 'utf8');
  }
}

/** A package whose names are not settled yet. */
export interface NamedPackage {
  content: PackageContent;
  /** Who publishes it, to tell apart two packages of the same name. */
  owner?: string;
  given: GivenNames;
  files: FileOp[];
  /** Files that it already has in the project, according to the lockfile. */
  held: ReadonlySet<string>;
  /** Its files with these names. */
  build(given: GivenNames): Promise<FileOp[]>;
}

const GROUP_OF: Partial<Record<FileOp['primitive'], NameGroup>> = {
  skill: 'skills',
  command: 'skills',
  agent: 'agents',
  instruction: 'rules',
};

/** What a file is the content of, by its name in the package; undefined when it cannot have another one. */
function sourceOf(p: NamedPackage, op: FileOp): { group: NameGroup; name: string } | undefined {
  const group = GROUP_OF[op.primitive];
  if (!group || op.path.startsWith(`${SHARED_FOLDER}/`)) return undefined;
  const folder = skillFolder(op.path)?.name;
  const base = path.posix.basename(op.path);
  const names = primitives(p.content)[group].map(({ name }) => name);
  const found = names.filter((name) => {
    const installed = p.given[group]?.[name] ?? name;
    return folder ? folder === installed : base.startsWith(`${installed}.`);
  });
  // `review.pr.md` is that of `review.pr` rather than of `review`.
  const name = found.sort((a, b) => b.length - a.length)[0];
  return name === undefined ? undefined : { group, name };
}

/**
 * Gives another name to what would replace the content of another package. Between two packages, the
 * one that already has the file keeps the name, then the first of the list. `files` and `given` are
 * updated; what still differs in the end is left for the deployment to refuse.
 */
export async function settleNames(packages: NamedPackage[]): Promise<void> {
  const holds = (p: NamedPackage, file: string): boolean => {
    const skill = skillFolder(file);
    return p.held.has(skill ? `${skill.folder}/${skill.name}/SKILL.md` : file);
  };
  for (let round = 0; round < 30; round++) {
    const byPath = new Map<string, Array<{ p: NamedPackage; op: FileOp }>>();
    for (const p of packages) {
      for (const op of p.files) {
        const claims = byPath.get(op.path);
        if (!claims) byPath.set(op.path, [{ p, op }]);
        else if (claims.at(-1)!.p !== p) claims.push({ p, op });
      }
    }
    const changed = new Map<NamedPackage, GivenNames>();
    // What has just been given another name leaves this one to the others.
    const leaves = (p: NamedPackage, op: FileOp): boolean => {
      const source = changed.has(p) ? sourceOf(p, op) : undefined;
      if (!source) return false;
      const { group, name } = source;
      return changed.get(p)?.[group]?.[name] !== p.given[group]?.[name];
    };
    for (const [file, all] of byPath) {
      if (all.length < 2) continue;
      const claims = all.filter(({ p, op }) => !leaves(p, op));
      const first = claims.find(({ p }) => holds(p, file)) ?? claims[0];
      for (const { p, op } of claims) {
        if (!first || p === first.p || op.bytes.equals(first.op.bytes)) continue;
        const source = sourceOf(p, op);
        if (!source) continue;
        const { group, name } = source;
        const names = otherNames(name, p.content, p.owner);
        const next = names[names.indexOf(p.given[group]?.[name] ?? '') + 1];
        if (!next) continue;
        const given = changed.get(p) ?? structuredClone(p.given);
        (given[group] ??= {})[name] = next;
        changed.set(p, given);
      }
    }
    if (changed.size === 0) return;
    for (const [p, given] of changed) {
      p.given = given;
      p.files = await p.build(given);
    }
  }
}

/** The names that a package takes now and did not have before, as `setup → kit-setup`. */
export const newNames = (given: GivenNames, before: GivenNames): string[] =>
  GROUPS.flatMap((group) =>
    Object.entries(given[group] ?? {})
      .filter(([name, to]) => before[group]?.[name] !== to)
      .map(([name, to]) => `${name} → ${to}`),
  );
