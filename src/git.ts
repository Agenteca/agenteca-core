import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AhubError } from './errors.js';
import { canonicalTreeHash, sha256Hex, type TreeEntry } from './hash.js';
import { t } from './i18n.js';

export interface GitOptions {
  /** Folder of the local git mirrors. */
  cacheDir: string;
  /**
   * URL replacements: identity `host/owner/repo` → real URL or path.
   * Used by the tests (local repositories) and by company mirrors.
   */
  mirrors?: Record<string, string>;
}

/**
 * Configuration forced on every git call: no prompt, no hook,
 * no materialised symbolic link, no exotic protocol.
 */
const SAFE_CONFIG = [
  '-c',
  'core.hooksPath=/dev/null',
  '-c',
  'core.symlinks=false',
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'protocol.ext.allow=never',
  '-c',
  'protocol.file.allow=always',
  '-c',
  'advice.detachedHead=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
];

function gitEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    // No question, no window for a password: only the sign-ins that git has already saved on this
    // computer. Git for Windows and macOS say where in the settings of the whole computer, which are
    // therefore read.
    GIT_ASKPASS: 'false',
    GCM_INTERACTIVE: process.env.GCM_INTERACTIVE ?? 'never',
    // Those settings can also turn Git LFS on: a package has the same bytes on every computer.
    GIT_LFS_SKIP_SMUDGE: '1',
    LC_ALL: 'C',
    ...extra,
  };
}

/** What git says when a host does not show it a repository: a private one and a missing one look the same. */
const REFUSED =
  /could not read (Username|Password)|terminal prompts disabled|Authentication failed|Access denied|Permission denied|(repository|project).*(not found|does not exist|could not be found)|not found or|returned error: (401|403|404)|does not appear to be a git repository|is this a git repository|unable to update url base from redirection/i;

/** Whether git failed because the repository is missing or closed to this person, not for want of an answer. */
export const isAccessRefused = (e: unknown): boolean =>
  e instanceof AhubError && (e.details as { refused?: boolean } | undefined)?.refused === true;

/** What the `git` of macOS says while the developer tools it belongs to are not installed. */
const ONLY_A_STUB = /^xcode-select: |^xcrun: error: invalid active developer path/m;

/** The error to give when git itself is not there; nothing when it ran. */
function missingGit(e: Error, cwd?: string, said = ''): AhubError | undefined {
  // A folder that is gone gives the same ENOENT as a missing program.
  const notFound = (e as NodeJS.ErrnoException).code === 'ENOENT' && (!cwd || existsSync(cwd));
  if (!notFound && !ONLY_A_STUB.test(said)) return undefined;
  return new AhubError(
    'GIT_MISSING',
    t(
      'installing extensions needs Git, which was not found on this computer. Get it from {0}, then open a new terminal, or restart your editor or assistant, and try again.',
      ['https://git-scm.com/downloads'],
    ),
  );
}

/** Never exposes credentials present in a URL. */
function redact(text: string): string {
  return text.replace(/(https?:\/\/)[^/@\s]+@/g, '$1***@');
}

/** A list of 300,000 files takes half of it: a repository made to fill the memory stops there. */
const MAX_ANSWER = 64 * 1024 * 1024;

export function git(
  args: string[],
  opts: { cwd?: string; env?: Record<string, string>; input?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      [...SAFE_CONFIG, ...args],
      { cwd: opts.cwd, env: gitEnv(opts.env), maxBuffer: MAX_ANSWER, encoding: 'utf8' },
      (err, stdout, stderr) => {
        if (err) {
          const missing = missingGit(err, opts.cwd, String(stderr));
          if (missing) return reject(missing);
          const detail = redact(String(stderr || err.message).trim())
            // Our own way of answering nothing to its questions.
            .replace(/^error: unable to read askpass response.*\n/m, '');
          const refused = REFUSED.test(detail);
          const url = refused
            ? [...args.map(redact).reverse(), detail]
                .map((x) => /(?:https?:\/\/|ssh:\/\/|git@)[^\s']+[^\s'/:.]/.exec(x)?.[0])
                .find(Boolean)
            : undefined;
          reject(
            new AhubError(
              'GIT_FAILED',
              t('git {0} failed: {1}', [redact(args[0] ?? ''), detail]) +
                (url
                  ? `\n${t('This repository does not exist, or git has no saved access to it on this computer. If it is private, sign in once from a terminal: git ls-remote {0}', [url])}`
                  : ''),
              { args: args.map(redact), ...(refused ? { refused: true } : {}) },
            ),
          );
        } else {
          resolve(stdout);
        }
      },
    );
    if (opts.input !== undefined) {
      // git can stop before it has read everything: its own error says why.
      child.stdin?.on('error', () => {});
      child.stdin?.end(opts.input);
    }
  });
}

export function defaultCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AHUB_CACHE_DIR) return env.AHUB_CACHE_DIR;
  const base = env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  return path.join(base, 'ahub');
}

export interface RemoteRefs {
  /** Commit HEAD points to. */
  head?: string;
  defaultBranch?: string;
  /** Tag name → commit (annotated tags already dereferenced, req-rs-002). */
  tags: Map<string, string>;
  branches: Map<string, string>;
}

/** Lists the remote references without cloning anything. */
export async function lsRemote(url: string): Promise<RemoteRefs> {
  const out = await git(['ls-remote', '--symref', '--', url]);
  const refs: RemoteRefs = { tags: new Map(), branches: new Map() };
  for (const line of out.split('\n')) {
    if (!line) continue;
    const sym = /^ref: refs\/heads\/(\S+)\tHEAD$/.exec(line);
    if (sym) {
      refs.defaultBranch = sym[1];
      continue;
    }
    const m = /^([0-9a-f]{40})\t(\S+)$/.exec(line);
    if (!m) continue;
    const [, sha, name] = m as unknown as [string, string, string];
    if (name === 'HEAD') refs.head = sha;
    else if (name.startsWith('refs/heads/')) refs.branches.set(name.slice(11), sha);
    else if (name.startsWith('refs/tags/')) {
      const tag = name.slice(10);
      if (tag.endsWith('^{}')) refs.tags.set(tag.slice(0, -3), sha);
      else if (!refs.tags.has(tag)) refs.tags.set(tag, sha);
    }
  }
  return refs;
}

/**
 * Branches and tags only. A full mirror would also bring every pull request of the repository
 * (GitHub publishes them as `refs/pull/*`): hundreds of megabytes for a popular repository.
 */
const MIRROR_REFSPECS = ['+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'];

const mirrorDir = (url: string, opts: GitOptions): string =>
  path.join(opts.cacheDir, 'git', createHash('sha256').update(url).digest('hex').slice(0, 32));

/** Creates or updates the local copy of a repository (bare, branches and tags); returns its git folder. */
export async function ensureMirror(url: string, opts: GitOptions, refresh = true): Promise<string> {
  const dir = mirrorDir(url, opts);
  if (existsSync(path.join(dir, 'HEAD'))) {
    // A copy made by ahub 0.2.2 or earlier is a full mirror, pull requests included: made again.
    if (!(await isFullMirror(dir))) {
      if (refresh)
        await git(['--git-dir', dir, 'fetch', '--quiet', '--prune', '--force', 'origin', ...MIRROR_REFSPECS]);
      return dir;
    }
  }
  await mkdir(path.dirname(dir), { recursive: true });
  const tmp = await mkdtemp(`${dir}.tmp-`);
  try {
    // A bare clone also records the default branch as HEAD.
    await git(['clone', '--quiet', '--bare', '--', url, tmp]);
    await git(['--git-dir', tmp, 'fetch', '--quiet', '--force', 'origin', MIRROR_REFSPECS[1]!]);
    await rm(dir, { recursive: true, force: true });
    await rename(tmp, dir);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    throw e;
  }
  return dir;
}

async function isFullMirror(gitDir: string): Promise<boolean> {
  try {
    return (await git(['--git-dir', gitDir, 'config', '--get', 'remote.origin.mirror'])).trim() === 'true';
  } catch {
    return false;
  }
}

/**
 * Fetches one commit that no branch or tag leads to (a pull request, for example), when the
 * repository allows it. Returns whether the commit is now there.
 */
export async function fetchCommit(gitDir: string, commit: string): Promise<boolean> {
  if (!/^[0-9a-f]{40}$/.test(commit)) return false;
  try {
    await git(['--git-dir', gitDir, 'fetch', '--quiet', 'origin', commit]);
  } catch {
    return false;
  }
  return hasCommit(gitDir, commit);
}

export async function hasCommit(gitDir: string, commit: string): Promise<boolean> {
  try {
    await git(['--git-dir', gitDir, 'cat-file', '-e', `${commit}^{commit}`]);
    return true;
  } catch {
    return false;
  }
}

export interface CommitCopy {
  gitDir: string;
  /** The whole repository is there, with its history: any other commit can be read from it. */
  complete: boolean;
}

/**
 * Makes one commit of a repository available locally: of all its files, only those of `folder` (or
 * the file it names) have to be there. A repository that is not known yet is not copied whole: a
 * skill of a few kilobytes can live in one of 150 MB. The whole copy is the way out when git or the
 * server cannot do it. Undefined when the repository does not have this commit.
 */
export async function copyCommit(
  url: string,
  commit: string,
  opts: GitOptions,
  folder?: string,
): Promise<CommitCopy | undefined> {
  if (!existsSync(path.join(mirrorDir(url, opts), 'HEAD'))) {
    try {
      return { gitDir: await copyPart(url, commit, opts, folder), complete: false };
    } catch {
      // git before 2.29, a server that gives neither a lone commit nor lone files, an unknown commit…
    }
  }
  let gitDir = await ensureMirror(url, opts, false);
  if (!(await hasCommit(gitDir, commit))) {
    gitDir = await ensureMirror(url, opts, true);
    if (!(await hasCommit(gitDir, commit)) && !(await fetchCommit(gitDir, commit))) return undefined;
  }
  return { gitDir, complete: true };
}

/** Work under way on each partial copy: two fetches at once in the same one would clash. */
const busy = new Map<string, Promise<unknown>>();

/**
 * Partial copy of a repository, next to where the whole one would be: the commits asked for, each
 * without its past (`refs/ahub/<commit>`), all their folders, and the files read so far.
 */
async function copyPart(url: string, commit: string, opts: GitOptions, folder?: string): Promise<string> {
  const dir = `${mirrorDir(url, opts)}-part`;
  const turn = (busy.get(dir) ?? Promise.resolve())
    .catch(() => {})
    .then(async () => {
      for (let attempt = 1; ; attempt++) {
        try {
          await fillPart(url, dir, commit, folder);
          return dir;
        } catch (e) {
          if (attempt >= 20 || !AT_WORK.test((e as Error).message)) throw e;
          await new Promise((r) => setTimeout(r, 100 + Math.random() * 200));
        }
      }
    });
  busy.set(dir, turn);
  try {
    return await turn;
  } finally {
    if (busy.get(dir) === turn) busy.delete(dir);
  }
}

/** What git says when another ahub (another window, another assistant) writes in the same copy. */
const AT_WORK = /\.lock'?: File exists|shallow file has changed|cannot lock ref/;

async function fillPart(url: string, dir: string, commit: string, folder?: string): Promise<void> {
  if (!existsSync(path.join(dir, 'HEAD'))) await createPart(url, dir);
  const ref = `refs/ahub/${commit}`;
  // Looked up by its name: asking for the object itself would make git fetch it, with its past.
  const known = await git(['--git-dir', dir, 'rev-parse', '--verify', '--quiet', ref]).catch(() => '');
  if (!known.trim())
    await fetchPart(dir, ['--depth', '1', '--no-tags', '--filter=blob:none', 'origin', `+${commit}:${ref}`]);
  const absent = await absentFiles(dir, commit, folder);
  if (absent.length > 0)
    await fetchPart(
      dir,
      [
        '--no-tags',
        '--no-write-fetch-head',
        '--recurse-submodules=no',
        '--filter=blob:none',
        '--stdin',
        'origin',
      ],
      absent,
    );
}

async function createPart(url: string, dir: string): Promise<void> {
  await mkdir(path.dirname(dir), { recursive: true });
  const tmp = await mkdtemp(`${dir}.tmp-`);
  try {
    await git(['init', '--quiet', '--bare', '--template=', '--', tmp]);
    for (const [key, value] of [
      ['core.repositoryformatversion', '1'],
      ['extensions.partialClone', 'origin'],
      ['remote.origin.url', url],
      ['remote.origin.promisor', 'true'],
      ['remote.origin.partialclonefilter', 'blob:none'],
    ] as const)
      await git(['--git-dir', tmp, 'config', key, value]);
    await rename(tmp, dir);
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    // Another ahub has just made it.
    if (!existsSync(path.join(dir, 'HEAD'))) throw e;
  }
}

/** `git fetch` in a partial copy, of the given objects or of what the arguments name. */
async function fetchPart(dir: string, args: string[], objects?: string[]): Promise<void> {
  // Objects asked for are missing: telling the server what is there would only take time.
  const noop = objects ? ['-c', 'fetch.negotiationAlgorithm=noop'] : [];
  await git(
    [...noop, '--git-dir', dir, 'fetch', '--quiet', ...args],
    objects ? { input: `${objects.join('\n')}\n` } : {},
  );
}

/** Files of a folder of a commit (all of them without `folder`) that a partial copy does not have yet. */
async function absentFiles(dir: string, commit: string, folder?: string): Promise<string[]> {
  const wanted = await git([
    ...['--git-dir', dir, 'ls-tree', '-r', '-z', '--full-tree', commit],
    ...(folder ? ['--', folder] : []),
  ]);
  const oids = new Set([...wanted.matchAll(/(?:^|\0)\d+ blob ([0-9a-f]{40})\t/g)].map((m) => m[1]!));
  if (oids.size === 0) return [];
  // `--missing=print` looks without fetching. It walks a folder: the one that holds the file, for a file.
  const type = folder
    ? await git(['--git-dir', dir, 'cat-file', '-t', `${commit}:${folder}`]).catch(() => '')
    : '';
  const parent = type.trim() === 'tree' ? folder! : folder ? path.posix.dirname(folder) : '.';
  const tree = parent === '.' ? `${commit}^{tree}` : `${commit}:${parent}`;
  const seen = await git(['--git-dir', dir, 'rev-list', '--objects', '--missing=print', tree]);
  return [...seen.matchAll(/^\?([0-9a-f]{40})/gm)].map((m) => m[1]!).filter((oid) => oids.has(oid));
}

/** Resolves a reference (branch, tag, SHA) to a 40-character commit in the mirror. */
export async function revParse(gitDir: string, ref: string): Promise<string | undefined> {
  for (const candidate of [`refs/tags/${ref}`, `refs/heads/${ref}`, ref]) {
    try {
      const out = (
        await git(['--git-dir', gitDir, 'rev-parse', '--verify', '--quiet', `${candidate}^{commit}`])
      ).trim();
      if (/^[0-9a-f]{40}$/.test(out)) return out;
    } catch {
      // essai suivant
    }
  }
  return undefined;
}

/**
 * Extracts the tree of a commit into `destDir`, or only `folder` (a folder or a file), at its place.
 * No hook is run and symbolic links are written as plain text files.
 */
export async function materialize(
  gitDir: string,
  commit: string,
  destDir: string,
  folder?: string,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const indexDir = await mkdtemp(path.join(os.tmpdir(), 'ahub-index-'));
  try {
    await git(['--git-dir', gitDir, '--work-tree', destDir, 'checkout', '-f', commit, '--', folder ?? '.'], {
      env: {
        GIT_INDEX_FILE: path.join(indexDir, 'index'),
        // The name of a folder is not a pattern.
        ...(folder ? { GIT_LITERAL_PATHSPECS: '1' } : {}),
      },
    });
  } catch (e) {
    // A commit without any file (or without this folder) makes "checkout" fail: nothing to extract.
    const names = ['ls-tree', '--name-only', '--full-tree', commit, ...(folder ? ['--', folder] : [])];
    const empty = (await git(['--git-dir', gitDir, ...names])).trim() === '';
    if (!empty) throw e;
  } finally {
    await rm(indexDir, { recursive: true, force: true });
  }
}

const LICENSE_NAMES = [/^LICENSE$/i, /^LICENSE\../i, /^COPYING$/i, /^NOTICE$/i];

/** The license among file names, `LICENSE` before `LICENSE.txt`, `COPYING` and `NOTICE`. */
export function licenseAmong(names: string[]): string | undefined {
  for (const re of LICENSE_NAMES) {
    const found = names.filter((n) => re.test(n)).sort()[0];
    if (found) return found;
  }
  return undefined;
}

/**
 * The license that covers a folder of a commit: the one it holds, or that of the nearest folder above.
 * Undefined when there is none, or when a partial copy lacks it and the repository cannot be reached.
 */
export async function nearestLicense(
  gitDir: string,
  commit: string,
  folder: string,
): Promise<{ name: string; bytes: Buffer } | undefined> {
  try {
    for (let at = folder; ; at = path.posix.dirname(at)) {
      const tree = at === '.' ? commit : `${commit}:${at}`;
      const out = await git(['--git-dir', gitDir, 'ls-tree', '-z', '--full-tree', tree]);
      const files = new Map(
        [...out.matchAll(/(?:^|\0)100\d+ blob ([0-9a-f]{40})\t([^\0]+)/g)].map((m) => [m[2]!, m[1]!]),
      );
      const name = licenseAmong([...files.keys()]);
      if (name) return { name, bytes: (await readBlobs(gitDir, [files.get(name)!])).get(files.get(name)!)! };
      if (at === '.') return undefined;
    }
  } catch {
    return undefined;
  }
}

/** Reads a batch of blobs with a single `git cat-file --batch` process. */
function readBlobs(gitDir: string, oids: string[]): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    const result = new Map<string, Buffer>();
    if (oids.length === 0) return resolve(result);
    const child = spawn('git', [...SAFE_CONFIG, '--git-dir', gitDir, 'cat-file', '--batch'], {
      env: gitEnv(),
    });
    const chunks: Buffer[] = [];
    child.stdout.on('data', (c: Buffer) => chunks.push(c));
    child.on('error', (e) =>
      reject(missingGit(e) ?? new AhubError('GIT_FAILED', t('git cat-file failed: {0}', [e.message]))),
    );
    child.on('close', (code) => {
      if (code !== 0)
        return reject(new AhubError('GIT_FAILED', t('git cat-file exited with code {0}', [code])));
      const buf = Buffer.concat(chunks);
      let pos = 0;
      for (const oid of oids) {
        const nl = buf.indexOf(10, pos);
        if (nl === -1) return reject(new AhubError('GIT_FAILED', t('truncated git cat-file output')));
        const header = buf.subarray(pos, nl).toString('utf8').split(' ');
        if (header[1] === 'missing')
          return reject(new AhubError('GIT_FAILED', t('missing git object: {0}', [oid])));
        const size = Number(header[2]);
        result.set(oid, buf.subarray(nl + 1, nl + 1 + size));
        pos = nl + 1 + size + 1;
      }
      resolve(result);
    });
    child.stdin.end(oids.join('\n') + '\n');
  });
}

interface RawTreeNode {
  mode: string;
  type: string;
  oid: string;
  children?: Map<string, RawTreeNode>;
}

/**
 * Computes the canonical hash of a git tree (spec §5.6.4) for a commit: its full tree, or that of a
 * `folder`. A file is hashed as a tree that holds it alone.
 * Submodules (mode 160000, outside the spec) are hashed on the identifier of their commit.
 */
export async function treeSha256(gitDir: string, commit: string, folder?: string): Promise<string> {
  const out = await git([
    ...['--git-dir', gitDir, 'ls-tree', '-r', '-t', '-z', '--full-tree', commit],
    ...(folder ? ['--', folder] : []),
  ]);
  const root: RawTreeNode = { mode: '040000', type: 'tree', oid: '', children: new Map() };
  const blobOids = new Set<string>();
  for (const record of out.split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    const [mode, type, oid] = record.slice(0, tab).split(' ') as [string, string, string];
    const parts = record.slice(tab + 1).split('/');
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      let next = node.children!.get(parts[i]!);
      if (!next) {
        next = { mode: '040000', type: 'tree', oid: '', children: new Map() };
        node.children!.set(parts[i]!, next);
      }
      node = next;
    }
    const name = parts[parts.length - 1]!;
    if (type === 'tree') {
      const existing = node.children!.get(name);
      node.children!.set(name, { mode, type, oid, children: existing?.children ?? new Map() });
    } else {
      node.children!.set(name, { mode, type, oid });
      if (type === 'blob') blobOids.add(oid);
    }
  }
  const blobs = await readBlobs(gitDir, [...blobOids]);
  const hashNode = (node: RawTreeNode): string => {
    const entries: TreeEntry[] = [];
    for (const [name, child] of node.children!) {
      let sha: string;
      if (child.type === 'tree') sha = hashNode(child);
      else if (child.type === 'blob') sha = sha256Hex(blobs.get(child.oid)!);
      else sha = sha256Hex(child.oid);
      entries.push({ mode: child.mode, name, sha256: sha });
    }
    return canonicalTreeHash(entries);
  };
  if (!folder) return hashNode(root);
  let node = root;
  const parts = folder.split('/').filter(Boolean);
  for (const [i, part] of parts.entries()) {
    const child = node.children?.get(part);
    if (!child) return canonicalTreeHash([]);
    if (i === parts.length - 1 && !child.children)
      return hashNode({ ...root, children: new Map([[part, child]]) });
    node = child;
  }
  return hashNode(node);
}
