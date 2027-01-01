import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import semver from 'semver';
import {
  cloneUrl,
  type DepRef,
  depIdentity,
  isVirtualFile,
  pathSegments,
  withRepositoryAt,
} from './depref.js';
import { AhubError, type Diagnostic, duringInstall } from './errors.js';
import {
  copyCommit,
  type GitOptions,
  isAccessRefused,
  licenseAmong,
  lsRemote,
  materialize,
  nearestLicense,
  type RemoteRefs,
  treeSha256,
} from './git.js';
import { envelope, sha256Hex } from './hash.js';
import { entryIdentity, type LockEntry } from './lockfile.js';
import type { Manifest } from './manifest.js';
import { contentFingerprint, type PackageContent, readPackage } from './package.js';
import {
  notAccepted,
  refusedBy,
  type RefusedPackage,
  type SpaceClient,
  type SpaceDelivery,
  type SpaceLimit,
} from './spaces.js';
import { t } from './i18n.js';
import { splitFrontmatter } from './yaml.js';

export interface ResolveOptions {
  git: GitOptions;
  /** Folder of the root manifest: base of local paths. */
  projectRoot: string;
  home: string;
  /** Working folder where packages are materialised. */
  workDir: string;
  now?: () => Date;
  maxDepth?: number;
  /** Lockfile entries by identity: replayed as is unless refreshed. */
  locked?: Map<string, LockEntry>;
  /** Identities to resolve again ignoring the lockfile; `all` for every one. */
  refresh?: Set<string> | 'all';
  /** Frozen installation: the lockfile is authoritative, any divergence is an error. */
  frozen?: boolean;
  includeDev?: boolean;
  /** `false`: does not follow the dependencies of packages (inspection of a single package). */
  transitive?: boolean;
  /** Private spaces of the servers where the person is signed in. */
  spaces?: SpaceClient;
  /** The files of an extension of a private space are only looked at. */
  lookOnly?: boolean;
  /** `false`: a package that is only looked at goes without the hash of the rest of its repository. */
  wholeTree?: boolean;
  /** What the private spaces of the person let them install from elsewhere. */
  limits?: SpaceLimit[];
  /** Identities that the command names: refused rather than left as they are. */
  named?: Set<string>;
  /** Whether everything that an entry of the lockfile installed is still in place. */
  inPlace?: (entry: LockEntry) => Promise<boolean>;
}

export interface ResolvedPackage {
  identity: string;
  ref: DepRef;
  depth: number;
  resolvedBy?: string;
  isDev: boolean;
  source: 'git' | 'local' | 'space';
  /** Installed before a private space refused it: it stays as it is, and gets nothing new. */
  held?: true;
  commit?: string;
  resolvedRef?: string;
  constraint?: string;
  resolvedTag?: string;
  resolvedAt?: string;
  /** Canonical hash of the package: its folder (or its file), the whole repository when it has none. */
  packageSha256?: string;
  /** Canonical hash of the whole repository, when it is there. */
  treeSha256?: string;
  localPath?: string;
  /** Hash of the files of a local package, or of an extension of a private space. */
  contentHash?: string;
  dir: string;
  content: PackageContent;
}

export type RefKind = 'semver' | 'literal' | 'none';

const LITERAL_TAG_RE = /^v?\d+\.\d+\.\d+$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** Classifies a git reference (req-rs-003): SemVer range, literal, or absent. */
export function classifyRef(ref: string | undefined): RefKind {
  if (ref === undefined || ref === '') return 'none';
  if (SHA_RE.test(ref) || LITERAL_TAG_RE.test(ref)) return 'literal';
  // node-semver dialect required by the spec (req-rs-007).
  return semver.validRange(ref) !== null && /[\d*xX]/.test(ref) ? 'semver' : 'literal';
}

/** Candidate tags: `v{version}`, `{version}` or `{name}--v{version}`; the others are dropped silently. */
export function versionsFromTags(tags: Iterable<string>, packageName: string): Map<string, string> {
  const out = new Map<string, string>();
  const prefix = `${packageName}--v`;
  for (const tag of tags) {
    let v: string | undefined;
    if (tag.startsWith(prefix)) v = tag.slice(prefix.length);
    else if (/^v?\d/.test(tag)) v = tag.replace(/^v/, '');
    if (!v) continue;
    const parsed = semver.valid(v);
    if (parsed && (!out.has(parsed) || tag.startsWith(prefix))) out.set(parsed, tag);
  }
  return out;
}

function packageShortName(ref: DepRef): string {
  return ref.virtualPath ? ref.virtualPath.split('/').pop()! : ref.repo!;
}

export function repoLocation(ref: DepRef, git: GitOptions): string {
  return git.mirrors?.[ref.repoUrl!] ?? cloneUrl(ref);
}

/**
 * Finds where the repository of an address ends when nothing in it says so
 * (`gitlab.com/acme/team/skills/pdf`), and corrects the reference in place. Only one split can be
 * right: a git host never has a repository and a group under the same name. The lockfile answers
 * without the network; otherwise each split is asked to the host, the usual `owner/repo` first.
 */
export async function settleRepository(
  ref: DepRef,
  git: GitOptions,
  opts: { lock?: LockEntry; read?: (url: string) => Promise<unknown> } = {},
): Promise<void> {
  if (ref.kind !== 'git' || !ref.unsure) return;
  const count = pathSegments(ref).length;
  const settle = (levels: number): void => {
    const found = withRepositoryAt(ref, levels);
    delete ref.unsure;
    delete ref.virtualPath;
    Object.assign(ref, found);
  };
  if (opts.lock && entryIdentity(opts.lock) === depIdentity(ref)) {
    const folder = opts.lock.virtual_path;
    return settle(count - (folder ? folder.split('/').length : 0));
  }
  const first = ref.owner!.split('/').length + 1;
  // The last segment of a single-file package is that file.
  const last = isVirtualFile(ref.virtualPath ?? '') ? count - 1 : count;
  const others = Array.from({ length: last - 1 }, (_, i) => i + 2).filter((n) => n !== first);
  const splits = [first, ...others.slice(0, 12)];
  const mirrored = splits.find((n) => git.mirrors?.[withRepositoryAt(ref, n).repoUrl!]);
  if (mirrored) return settle(mirrored);
  let failure: unknown;
  for (const levels of splits) {
    try {
      await (opts.read ?? lsRemote)(repoLocation(withRepositoryAt(ref, levels), git));
      return settle(levels);
    } catch (e) {
      // The host itself does not answer: asking it again under another name says nothing more.
      if (!isAccessRefused(e)) throw e;
      failure ??= e;
    }
  }
  throw new AhubError(
    'GIT_FAILED',
    t(
      'no repository found at {0}: it does not exist, or git has no saved access to it on this computer. If the address goes on after the repository, write .git at the end of its name.',
      [depIdentity(ref)],
    ),
    { identity: depIdentity(ref), cause: (failure as Error).message },
  );
}

interface Request {
  ref: DepRef;
  depth: number;
  by?: string;
  /** The package of the manifest that brings this one, itself most of the time. */
  from?: string;
  isDev: boolean;
  /** Folder of the declaring package (for local paths) and its allowed root. */
  baseDir: string;
  boundary?: string;
  /** Asked by the person, or by a folder of theirs: the rules of their private spaces apply. */
  asked: boolean;
  /** Brought by a package that stays as it is. */
  held?: true;
}

class Restart extends Error {}

/**
 * Resolves the dependency graph of a manifest: breadth-first walk,
 * intersection of SemVer ranges across chains (req-rs-001), fails closed if
 * the intersection is empty. `diagnostics` is about the resolution: what the content of a package
 * calls for stays with it.
 */
export async function resolveAll(
  manifest: Manifest,
  opts: ResolveOptions,
): Promise<{ packages: ResolvedPackage[]; diagnostics: Diagnostic[] }> {
  const constraints = new Map<string, Set<string>>();
  const at: { package?: string } = {};
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      return await resolveOnce(manifest, opts, constraints, at);
    } catch (e) {
      if (!(e instanceof Restart)) throw at.package ? duringInstall(e, { identities: [at.package] }) : e;
    }
  }
  throw new AhubError('RESOLUTION_FAILED', t('dependency resolution does not converge'));
}

async function resolveOnce(
  manifest: Manifest,
  opts: ResolveOptions,
  constraints: Map<string, Set<string>>,
  /** The package of the manifest being read, for an error to say which one it is about. */
  at: { package?: string },
): Promise<{ packages: ResolvedPackage[]; diagnostics: Diagnostic[] }> {
  const diagnostics: Diagnostic[] = [];
  const resolved = new Map<string, ResolvedPackage>();
  const remoteCache = new Map<string, RemoteRefs>();
  const maxDepth = opts.maxDepth ?? 50;
  const now = opts.now ?? (() => new Date());

  const queue: Request[] = manifest.apm.map((ref) => ({
    ref,
    depth: 1,
    isDev: false,
    baseDir: opts.projectRoot,
    asked: true,
  }));
  if (opts.includeDev !== false) {
    queue.push(
      ...manifest.devApm.map((ref) => ({
        ref,
        depth: 1,
        isDev: true,
        baseDir: opts.projectRoot,
        asked: true,
      })),
    );
  }
  const refused = new Map<string, RefusedPackage>();

  const remoteRefs = async (url: string): Promise<RemoteRefs> => {
    let r = remoteCache.get(url);
    if (!r) {
      r = await lsRemote(url);
      remoteCache.set(url, r);
    }
    return r;
  };

  while (queue.length > 0) {
    const req = queue.shift()!;
    const { ref } = req;
    at.package = req.from ?? depIdentity(ref);
    if (ref.kind === 'registry') {
      throw new AhubError(
        'UNSUPPORTED',
        t('registry dependency "{0}": not supported in v0.1', [ref.registryId]),
      );
    }
    if (req.depth > maxDepth) {
      throw new AhubError(
        'RESOLUTION_FAILED',
        t('maximum depth ({0}) exceeded while resolving {1}', [maxDepth, depIdentity(ref)]),
      );
    }

    let pkg: ResolvedPackage;
    if (ref.kind === 'local') {
      const abs = resolveLocalPath(ref.localPath!, req.baseDir, opts.home);
      if (req.boundary && !isInside(req.boundary, abs)) {
        throw new AhubError(
          'RESOLUTION_FAILED',
          t('local path "{0}" leaves the repository that declares it', [ref.localPath]),
        );
      }
      const identity = req.boundary ? `local:${abs}` : depIdentity(ref);
      if (resolved.has(identity)) continue;
      const content = await readPackage(abs, path.basename(abs));
      const contentHash = envelope(
        sha256Hex(
          content.sourceFiles
            .map((f) => `${f.relPath}\u0000${sha256Hex(f.bytes)}`)
            .sort()
            .join('\n'),
        ),
      );
      pkg = {
        identity,
        ref,
        depth: req.depth,
        isDev: req.isDev,
        source: 'local',
        localPath: ref.localPath!,
        contentHash,
        dir: abs,
        content,
      };
      if (req.by) pkg.resolvedBy = req.by;
    } else if (ref.kind === 'space') {
      const identity = depIdentity(ref);
      if (resolved.has(identity)) continue;
      pkg = await resolveSpace(req, identity, opts, diagnostics);
    } else {
      const identity = depIdentity(ref);
      const kind = classifyRef(ref.ref);
      const existing = resolved.get(identity);
      const limit = req.asked ? refusedBy(ref, opts.limits) : undefined;
      if (limit) {
        const lock = opts.locked?.get(identity);
        const stays =
          !opts.named?.has(identity) &&
          lock !== undefined &&
          lockMatches(lock, ref, kind, constraints.get(identity)) &&
          (await opts.inPlace?.(lock));
        if (!stays) {
          refused.set(identity, {
            package: identity,
            space: limit.space,
            name: limit.name,
            rule: limit.rule,
          });
          continue;
        }
        if (isRefreshed(identity, req, opts))
          diagnostics.push({
            code: 'UPDATE_NOT_ACCEPTED',
            message: t('{0}: not updated, your private space "{1}" does not accept it', [
              identity,
              limit.name,
            ]),
          });
        req.held = true;
      }

      if (kind === 'semver') {
        const set = constraints.get(identity) ?? new Set<string>();
        const isNew = !set.has(ref.ref!);
        set.add(ref.ref!);
        constraints.set(identity, set);
        if (existing) {
          const version = existing.resolvedTag
            ? semver.valid(existing.resolvedTag.replace(/^.*--v|^v/, ''))
            : null;
          if (isNew && (!version || !semver.satisfies(version, ref.ref!))) throw new Restart();
          continue;
        }
      } else if (existing) {
        if ((existing.ref.ref ?? '') !== (ref.ref ?? '') && existing.depth > 1 && req.depth > 1) {
          throw new AhubError(
            'RESOLUTION_FAILED',
            t('incompatible versions for {0}: "{1}" (via {2}) and "{3}" (via {4})', [
              identity,
              existing.ref.ref ?? t('default'),
              existing.resolvedBy,
              ref.ref ?? t('default'),
              req.by,
            ]),
          );
        }
        if ((existing.ref.ref ?? '') !== (ref.ref ?? '')) {
          diagnostics.push({
            code: 'DEPENDENCY_REF_OVERRIDDEN',
            message: t('{0}: reference "{1}" requested by {2} is overridden by "{3}"', [
              identity,
              ref.ref ?? t('default'),
              req.by ?? t('the manifest'),
              existing.ref.ref ?? t('default'),
            ]),
          });
        }
        continue;
      }

      pkg = await resolveGit(req, identity, kind, constraints.get(identity), opts, remoteRefs, now);
    }

    resolved.set(pkg.identity, pkg);
    for (const child of opts.transitive === false ? [] : (pkg.content.manifest?.apm ?? [])) {
      if (pkg.source === 'space' && child.kind === 'local')
        throw new AhubError(
          'RESOLUTION_FAILED',
          t(
            '"{0}" needs the folder {1} of its repository, but a private space gives each extension alone: its apm.yml must name the other one by its full address',
            [pkg.content.name, child.localPath],
          ),
          { identity: pkg.identity },
        );
      const childReq: Request = {
        ref: child,
        depth: req.depth + 1,
        by: pkg.identity,
        from: at.package,
        isDev: req.isDev,
        baseDir: pkg.dir,
        // What an accepted package brings by itself comes with it.
        asked: req.asked && pkg.source === 'local',
      };
      if (pkg.source !== 'local') childReq.boundary = repoRootOf(pkg);
      if (pkg.held) childReq.held = true;
      queue.push(childReq);
    }
  }
  delete at.package;
  if (refused.size > 0) throw notAccepted([...refused.values()]);
  return { packages: [...resolved.values()], diagnostics };
}

function repoRootOf(pkg: ResolvedPackage): string {
  if (!pkg.ref.virtualPath) return pkg.dir;
  const depth = pkg.ref.virtualPath.split('/').length;
  return path.resolve(pkg.dir, ...Array(depth).fill('..'));
}

function isInside(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function resolveLocalPath(localPath: string, baseDir: string, home: string): string {
  if (localPath.startsWith('~/')) return path.resolve(home, localPath.slice(2));
  return path.resolve(baseDir, localPath);
}

async function resolveGit(
  req: Request,
  identity: string,
  kind: RefKind,
  ranges: Set<string> | undefined,
  opts: ResolveOptions,
  remoteRefs: (url: string) => Promise<RemoteRefs>,
  now: () => Date,
): Promise<ResolvedPackage> {
  const { ref } = req;
  const pkg: Partial<ResolvedPackage> = { identity, ref, depth: req.depth, isDev: req.isDev, source: 'git' };
  if (req.by) pkg.resolvedBy = req.by;
  if (req.held) pkg.held = true;

  const lock = opts.locked?.get(identity);
  const refreshed = isRefreshed(identity, req, opts);
  const matches = lockMatches(lock, ref, kind, ranges);
  if (opts.frozen && !matches) throw notFrozen(identity);

  await settleRepository(ref, opts.git, { ...(lock ? { lock } : {}), read: remoteRefs });
  const url = repoLocation(ref, opts.git);
  if (matches && !refreshed) {
    pkg.commit = lock!.resolved_commit!;
    // Only what the manifest asks for: up to 0.8.2 the lockfile had the default branch when it asks nothing.
    if (ref.ref) pkg.resolvedRef = lock!.resolved_ref ?? ref.ref;
    if (lock!.constraint !== undefined) pkg.constraint = lock!.constraint;
    if (lock!.resolved_tag !== undefined) pkg.resolvedTag = lock!.resolved_tag;
    if (lock!.resolved_at !== undefined) pkg.resolvedAt = lock!.resolved_at;
  } else if (kind === 'semver') {
    const refs = await remoteRefs(url);
    const versions = versionsFromTags(refs.tags.keys(), packageShortName(ref));
    const combined = [...(ranges ?? new Set([ref.ref!]))].join(' ');
    const best = semver.maxSatisfying([...versions.keys()], combined);
    if (!best) {
      throw new AhubError(
        'RESOLUTION_FAILED',
        t('no tag of {0} satisfies {1}', [
          identity,
          [...(ranges ?? [ref.ref!])].map((r) => `"${r}"`).join(', '),
        ]),
        { identity, ranges: [...(ranges ?? [])] },
      );
    }
    const tag = versions.get(best)!;
    pkg.commit = refs.tags.get(tag)!;
    pkg.resolvedRef = ref.ref!;
    pkg.constraint = ref.ref!;
    pkg.resolvedTag = tag;
    pkg.resolvedAt = now()
      .toISOString()
      .replace(/\.\d{3}Z$/, '+00:00');
  } else if (kind === 'literal' && SHA_RE.test(ref.ref!)) {
    pkg.commit = ref.ref!;
    pkg.resolvedRef = ref.ref!;
  } else {
    const refs = await remoteRefs(url);
    if (kind === 'none') {
      if (!refs.head)
        throw new AhubError('RESOLUTION_FAILED', t('{0}: the repository has no default branch', [identity]));
      pkg.commit = refs.head;
    } else {
      const commit = refs.tags.get(ref.ref!) ?? refs.branches.get(ref.ref!);
      if (!commit)
        throw new AhubError(
          'RESOLUTION_FAILED',
          t('{0}: reference "{1}" does not exist (neither a tag nor a branch)', [identity, ref.ref]),
          { identity },
        );
      pkg.commit = commit;
      pkg.resolvedRef = ref.ref!;
    }
  }

  // Hashes recorded at installation. Up to 0.8.1 the lockfile only had that of the whole repository,
  // for a package that is a folder of it too: checked once more, then replaced.
  const recorded = matches && !refreshed ? lock : undefined;
  const recordedPackage = ref.virtualPath ? recorded?.['x-ahub']?.tree_sha256 : recorded?.tree_sha256;
  const recordedTree = recordedPackage ? undefined : recorded?.tree_sha256;

  const copy = await copyCommit(url, pkg.commit!, opts.git, recordedTree ? undefined : ref.virtualPath);
  if (!copy)
    throw new AhubError(
      'RESOLUTION_FAILED',
      t('{0}: commit {1} cannot be found in the repository', [identity, pkg.commit]),
      { identity },
    );

  pkg.packageSha256 = envelope(await treeSha256(copy.gitDir, pkg.commit!, ref.virtualPath));
  if (!ref.virtualPath) pkg.treeSha256 = pkg.packageSha256;
  else if (recordedTree) pkg.treeSha256 = envelope(await treeSha256(copy.gitDir, pkg.commit!));
  else if (copy.complete && opts.transitive === false && opts.wholeTree !== false)
    pkg.treeSha256 = envelope(await wholeTree(copy.gitDir, pkg.commit!));
  for (const [expected, actual] of [
    [recordedPackage, pkg.packageSha256],
    [recordedTree, pkg.treeSha256],
  ])
    if (expected && expected !== actual)
      // req-lk-015: fails closed if the tree no longer matches the recorded hash.
      throw new AhubError(
        'LOCK_MISMATCH',
        t('{0}: expected tree_sha256 {1}, observed {2}', [identity, expected, actual]),
        { identity, expected, actual },
      );

  const read = await readAtCommit(ref, pkg.commit!, copy.gitDir, opts.workDir);
  // A package that names others by their place in the repository needs the rest of it.
  if (
    ref.virtualPath &&
    opts.transitive !== false &&
    read.content.manifest?.apm.some((d) => d.kind === 'local')
  ) {
    const whole = await copyCommit(url, pkg.commit!, opts.git);
    if (whole) await materialize(whole.gitDir, pkg.commit!, repoFolder(ref, pkg.commit!, opts.workDir));
  }
  pkg.dir = read.dir;
  pkg.content = read.content;
  return pkg as ResolvedPackage;
}

/**
 * Hash of a whole commit, for someone who only looks. A commit never changes: a repository of dozens of
 * packages is read once, not once for each of them. Nothing is checked against this copy of the answer.
 */
async function wholeTree(gitDir: string, commit: string): Promise<string> {
  const key = `${gitDir}\0${commit}`;
  let hash = wholeTrees.get(key);
  if (hash === undefined) {
    hash = await treeSha256(gitDir, commit);
    if (wholeTrees.size >= 1000) wholeTrees.delete(wholeTrees.keys().next().value!);
    wholeTrees.set(key, hash);
  }
  return hash;
}
const wholeTrees = new Map<string, string>();

const notFrozen = (identity: string): AhubError =>
  new AhubError(
    'LOCK_MISMATCH',
    t('frozen install: {0} is missing from the lockfile or no longer matches the manifest', [identity]),
    { identity },
  );

/** Whether a package is resolved again, whatever the lockfile says. */
const isRefreshed = (identity: string, req: Request, opts: ResolveOptions): boolean =>
  !req.held && (opts.refresh === 'all' || (opts.refresh instanceof Set && opts.refresh.has(identity)));

/** Whether the lockfile still answers what the manifest asks for. */
function lockMatches(
  lock: LockEntry | undefined,
  ref: DepRef,
  kind: RefKind,
  ranges: Set<string> | undefined,
): boolean {
  return (
    lock?.resolved_commit !== undefined &&
    (lock.constraint ?? lock.resolved_ref ?? '') === (ref.ref ?? lock.resolved_ref ?? '') &&
    // An extra range coming from another chain must still be satisfied by the locked version.
    (kind !== 'semver' || lockSatisfies(lock, ranges))
  );
}

/**
 * An extension of a private space. Its server only gives the current version, and only to those who see
 * it at that moment. What is installed and in place is read from the copy kept on this computer: the
 * other changes of the project do not need the server for it.
 */
async function resolveSpace(
  req: Request,
  identity: string,
  opts: ResolveOptions,
  diagnostics: Diagnostic[],
): Promise<ResolvedPackage> {
  const { ref } = req;
  const lock = opts.locked?.get(identity);
  const expected = lock?.resolved_hash?.replace(/^sha256:/, '');
  if (opts.frozen && !expected) throw notFrozen(identity);
  if (!opts.spaces)
    throw new AhubError('AUTH_REQUIRED', t('"{0}" comes from a private space: sign in first', [identity]));
  const refreshed = isRefreshed(identity, req, opts);
  let given: SpaceDelivery | undefined;
  if (expected && !refreshed && (await opts.inPlace?.(lock!))) given = await opts.spaces.kept(ref, expected);
  try {
    given ??= await opts.spaces.files(
      { ...ref, ...(lock?.name && !ref.label ? { label: lock.name } : {}) },
      opts.lookOnly ? 'read' : 'install',
    );
  } catch (e) {
    // It would stop every other change of the project: say how to go on without it.
    if (lock && e instanceof AhubError && e.code === 'NOT_FOUND')
      throw new AhubError(
        e.code,
        `${e.message}. ${t('To go on without it: ahub remove {0}', [lock.name ?? identity])}`,
        e.details,
      );
    throw e;
  }
  const same = expected === given.fingerprint;
  if (expected && !same && !refreshed) {
    if (opts.frozen)
      throw new AhubError(
        'LOCK_MISMATCH',
        t('"{0}": its private space no longer gives the version of the lockfile. Run "ahub update {0}".', [
          given.name,
        ]),
        { identity, expected, actual: given.fingerprint },
      );
    diagnostics.push({
      code: 'SPACE_VERSION_REPLACED',
      message: t(
        '"{0}": its private space no longer gives the version of the lockfile, the current one replaces it',
        [given.name],
      ),
    });
  }
  const { dir, content } = await readDelivery(given, opts.workDir, identity);
  return {
    identity,
    ref: { ...ref, label: content.name },
    depth: req.depth,
    ...(req.by ? { resolvedBy: req.by } : {}),
    isDev: req.isDev,
    source: 'space',
    // Its repository may have changed elsewhere: the same extension keeps the commit it was read at.
    commit: (same && lock?.resolved_commit) || given.commit,
    contentHash: envelope(given.fingerprint),
    dir,
    content,
  };
}

/** Writes the files that a space gave, and reads the package they make: exactly what was announced. */
async function readDelivery(
  given: SpaceDelivery,
  workDir: string,
  identity: string,
): Promise<{ dir: string; content: PackageContent }> {
  const dir = path.join(workDir, `space-${sha256Hex(`${identity}@${given.fingerprint}`).slice(0, 24)}`);
  for (const f of given.files) {
    const rel = safeRelativePath(f.path);
    if (!rel) throw new AhubError('PACKAGE_INVALID', t('invalid file path from the catalog: {0}', [f.path]));
    const target = path.join(dir, ...rel.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, f.bytes, { mode: f.executable ? 0o700 : 0o600 });
  }
  const content = await readPackage(dir, given.folderName);
  if (contentFingerprint(content.sourceFiles) !== given.fingerprint)
    throw new AhubError(
      'PACKAGE_INVALID',
      t('"{0}": what the private space gave is not what it announced: nothing was installed', [given.name]),
      { identity },
    );
  return { dir, content };
}

/** A relative path inside the package, with no way out of its folder. */
export function safeRelativePath(p: string): string | undefined {
  if (!p || p.length > 1024 || p.includes('\\') || p.includes('\0') || p.startsWith('/')) return undefined;
  const parts = p.split('/');
  if (parts.some((x) => x === '' || x === '.' || x === '..' || /^[A-Za-z]:$/.test(x))) return undefined;
  return parts.join('/');
}

/** Where the files of a commit are extracted, at their place in the repository. */
const repoFolder = (ref: DepRef, commit: string, workDir: string): string =>
  path.join(workDir, sha256Hex(`${ref.repoUrl}@${commit}`).slice(0, 24));

/** Reads a package at a commit of its repository, from the local copy of the repository. */
async function readAtCommit(
  ref: DepRef,
  commit: string,
  gitDir: string,
  workDir: string,
): Promise<{ dir: string; content: PackageContent }> {
  const repoDir = repoFolder(ref, commit, workDir);
  await materialize(gitDir, commit, repoDir, ref.virtualPath);

  if (!ref.virtualPath || !isVirtualFile(ref.virtualPath)) {
    const dir = ref.virtualPath ? path.join(repoDir, ...ref.virtualPath.split('/')) : repoDir;
    const content = await readPackage(dir, packageShortName(ref));
    await carryLicenses(content, gitDir, commit, ref.virtualPath);
    return { dir, content };
  }
  // Single-file virtual package (req-mf-008): rebuilt as a minimal package.
  const base = path.posix.basename(ref.virtualPath);
  const sub = base.endsWith('.agent.md')
    ? 'agents'
    : base.endsWith('.prompt.md')
      ? 'prompts'
      : 'instructions';
  const dir = path.join(workDir, `${sha256Hex(`${depIdentity(ref)}@${commit}`).slice(0, 24)}-file`);
  await mkdir(path.join(dir, '.apm', sub), { recursive: true });
  await copyFile(path.join(repoDir, ...ref.virtualPath.split('/')), path.join(dir, '.apm', sub, base));
  const content = await readPackage(dir, base.replace(/\.(agent|prompt|instructions)\.md$/, ''));
  // With no manifest, the description of the file (front matter) describes the package.
  if (!content.description) {
    const text = await readFile(path.join(dir, '.apm', sub, base), 'utf8');
    const description = splitFrontmatter(text, base).frontmatter?.description;
    if (typeof description === 'string' && description.trim())
      content.description = description.trim().slice(0, 1024);
  }
  return { dir, content };
}

/**
 * A skill copied out of its repository takes along the license that covers it, when that file is not
 * in its own folder. The apm tool does the same: without the file, it takes the skill for another one.
 */
async function carryLicenses(
  content: PackageContent,
  gitDir: string,
  commit: string,
  packageFolder = '.',
): Promise<void> {
  const known = new Map<string, ReturnType<typeof nearestLicense>>();
  for (const skill of content.skills) {
    if (skill.sourceDir === '.' && packageFolder === '.') continue;
    if (licenseAmong(skill.files.map((f) => f.relPath))) continue;
    const above = path.posix.dirname(path.posix.join(packageFolder, skill.sourceDir));
    if (!known.has(above)) known.set(above, nearestLicense(gitDir, commit, above));
    const license = await known.get(above)!;
    if (!license) continue;
    const { name, bytes } = license;
    skill.files.push({ relPath: name, bytes, executable: false });
    const relPath = path.posix.join(skill.sourceDir, name);
    if (!content.sourceFiles.some((f) => f.relPath === relPath))
      content.sourceFiles.push({ relPath, bytes, executable: false });
  }
  if (content.shared) {
    const license = await nearestLicense(gitDir, commit, packageFolder);
    if (license) content.shared.license = { relPath: license.name, bytes: license.bytes, executable: false };
  }
}

/**
 * The content of a package at an earlier commit, to compare an update with the version installed.
 * Undefined when it can no longer be read (rewritten history, a folder that was renamed).
 */
export async function readEarlierVersion(
  ref: DepRef,
  lock: LockEntry,
  opts: { git: GitOptions; workDir: string; spaces?: SpaceClient },
): Promise<PackageContent | undefined> {
  const commit = lock.resolved_commit;
  try {
    if (ref.kind === 'space') {
      const kept = await opts.spaces?.kept(ref, String(lock.resolved_hash).replace(/^sha256:/, ''));
      return kept && (await readDelivery(kept, opts.workDir, depIdentity(ref))).content;
    }
    if (ref.kind !== 'git' || !commit) return undefined;
    const copy = await copyCommit(repoLocation(ref, opts.git), commit, opts.git, ref.virtualPath);
    return copy && (await readAtCommit(ref, commit, copy.gitDir, opts.workDir)).content;
  } catch {
    return undefined;
  }
}

function lockSatisfies(lock: LockEntry, ranges: Set<string> | undefined): boolean {
  if (!ranges || ranges.size === 0) return true;
  if (!lock.resolved_tag) return false;
  const v = semver.valid(lock.resolved_tag.replace(/^.*--v|^v/, ''));
  return v !== null && [...ranges].every((r) => semver.satisfies(v, r));
}

export interface OutdatedInfo {
  identity: string;
  name: string;
  current: string;
  wanted: string;
  latest: string;
  kind: RefKind;
  outdated: boolean;
  /** The private space that no longer lets the person update it. */
  refused?: SpaceLimit;
}

/** Compares a locked direct dependency with the remote state, without installing anything. */
export async function checkOutdated(
  ref: DepRef,
  lock: LockEntry | undefined,
  git: GitOptions,
  spaces?: SpaceClient,
): Promise<OutdatedInfo | undefined> {
  const identity = depIdentity(ref);
  if (ref.kind === 'space') {
    const before = lock?.version ?? (lock?.resolved_commit?.slice(0, 7) || '—');
    if (!spaces)
      throw new AhubError('AUTH_REQUIRED', t('"{0}" comes from a private space: sign in first', [identity]));
    const now = await spaces.extension({ ...ref, ...(lock?.name ? { label: lock.name } : {}) });
    const outdated = lock?.resolved_hash !== envelope(now.fingerprint);
    // Most skills have no version number: the first characters of its hash tell two of them apart.
    const next = !outdated
      ? before
      : now.version && now.version !== before
        ? now.version
        : now.fingerprint.slice(0, 7);
    return {
      identity,
      name: lock?.name ?? now.name,
      current: before,
      wanted: next,
      latest: next,
      kind: 'none',
      outdated,
    };
  }
  if (ref.kind !== 'git') return undefined;
  const kind = classifyRef(ref.ref);
  await settleRepository(ref, git, lock ? { lock } : {});
  const refs = await lsRemote(repoLocation(ref, git));
  const versions = versionsFromTags(refs.tags.keys(), packageShortName(ref));
  const latestVersion = semver.maxSatisfying([...versions.keys()], '*');
  const latestTag = latestVersion ? versions.get(latestVersion)! : undefined;
  const short = (sha?: string): string => (sha ? sha.slice(0, 7) : '—');
  const current =
    lock?.resolved_tag ??
    (lock?.resolved_ref && !SHA_RE.test(lock.resolved_ref) && LITERAL_TAG_RE.test(lock.resolved_ref)
      ? lock.resolved_ref
      : short(lock?.resolved_commit));

  let wanted = current;
  let outdated = false;
  if (kind === 'semver') {
    const best = semver.maxSatisfying([...versions.keys()], ref.ref!);
    if (best) {
      wanted = versions.get(best)!;
      outdated = refs.tags.get(wanted) !== lock?.resolved_commit;
    }
  } else if (kind === 'none' || (kind === 'literal' && refs.branches.has(ref.ref!))) {
    const head = kind === 'none' ? refs.head : refs.branches.get(ref.ref!);
    wanted = short(head);
    outdated = head !== undefined && head !== lock?.resolved_commit;
  }
  const latest = latestTag ?? wanted;
  return {
    identity,
    name: lock?.name ?? packageShortName(ref),
    current,
    wanted,
    latest,
    kind,
    outdated: outdated || lock === undefined,
  };
}
