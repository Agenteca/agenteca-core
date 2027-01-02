import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ADAPTERS, detectTargets } from './adapters/index.js';
import type { AdapterResult, ExecutableNotice, Scope } from './adapters/types.js';
import {
  applyDeploy,
  type ApplyOptions,
  type ApplyResult,
  type DeployPlan,
  type PackageOps,
  planFingerprint,
  prepareDeploy,
  type PreparedDeploy,
  type PriorPackageState,
} from './deploy.js';
import { canonicalDepString, type DepRef, depIdentity, isVirtualFile, parseDepString } from './depref.js';
import { AhubError, type Diagnostic, duringInstall, failedInstall, type FailedInstall } from './errors.js';
import { defaultCacheDir, type GitOptions } from './git.js';
import {
  emptyLockfile,
  entryIdentity,
  entrySpace,
  LEGACY_LOCK_FILE,
  LOCK_FILE,
  type LockEntry,
  type Lockfile,
  parseLockfile,
  serializeLockfile,
  spaceFilesUrl,
} from './lockfile.js';
import {
  MANIFEST_FILE,
  ManifestFile,
  NAMED_TARGETS,
  SUPPORTED_TARGETS,
  type Target,
  targetName,
} from './manifest.js';
import { compareUrl, describeChanges, type PackageChanges } from './changes.js';
import {
  type PackageContent,
  type PackageSummary,
  readPackage,
  summarizePackage,
  withoutConnections,
} from './package.js';
import {
  checkOutdated,
  type OutdatedInfo,
  readEarlierVersion,
  resolveAll,
  type ResolvedPackage,
  safeRelativePath,
  settleRepository,
} from './resolver.js';
import { refusedBy, type SpaceClient, type SpaceLimit } from './spaces.js';
import { type Finding, hasBlocking, scanFilesInTurns } from './scan.js';
import { fileHash, stableStringify } from './hash.js';
import { t } from './i18n.js';
import { writesEntries } from './merge.js';
import {
  type GivenNames,
  keptNames,
  type NamedPackage,
  newNames,
  settleNames,
  withNames,
  writeNames,
} from './names.js';
import { markShared, placeShared, SHARED_FOLDER } from './shared.js';
import { withoutEnd } from './text.js';
import { splitFrontmatter } from './yaml.js';

export const AHUB_VERSION = '0.17.4';

export interface ProjectContext {
  /** Deployment root: the project folder, or the home folder in user scope. */
  root: string;
  scope: Scope;
  home: string;
  manifestPath: string;
  lockPath: string;
  git: GitOptions;
  now?: () => Date;
  /** Private spaces of the servers where the person is signed in. */
  spaces?: SpaceClient;
  /** What these spaces let the person install from elsewhere. */
  limits?: SpaceLimit[];
}

/**
 * Execution context. User scope: manifest and lockfile in
 * `~/.apm/` (same location as `apm -g`, declared in CONFORMANCE.md, req-tg-014).
 */
export function createContext(opts: {
  cwd: string;
  global?: boolean;
  env?: NodeJS.ProcessEnv;
}): ProjectContext {
  const env = opts.env ?? process.env;
  const home = env.AHUB_HOME || os.homedir();
  const git: GitOptions = { cacheDir: defaultCacheDir(env) };
  if (env.AHUB_GIT_MIRRORS) {
    try {
      git.mirrors = JSON.parse(env.AHUB_GIT_MIRRORS) as Record<string, string>;
    } catch {
      throw new AhubError('USAGE', t('AHUB_GIT_MIRRORS must be a JSON object { "host/owner/repo": "url" }'));
    }
  }
  if (opts.global) {
    const dir = env.AHUB_USER_DIR || path.join(home, '.apm');
    return {
      root: home,
      scope: 'user',
      home,
      manifestPath: path.join(dir, MANIFEST_FILE),
      lockPath: path.join(dir, LOCK_FILE),
      git,
    };
  }
  const root = path.resolve(opts.cwd);
  return {
    root,
    scope: 'project',
    home,
    manifestPath: path.join(root, MANIFEST_FILE),
    lockPath: path.join(root, LOCK_FILE),
    git,
  };
}

export async function loadManifest(ctx: ProjectContext): Promise<ManifestFile | undefined> {
  if (!existsSync(ctx.manifestPath)) return undefined;
  return ManifestFile.parse(await readFile(ctx.manifestPath, 'utf8'), MANIFEST_FILE);
}

export async function loadLock(ctx: ProjectContext): Promise<Lockfile | undefined> {
  if (existsSync(ctx.lockPath)) return parseLockfile(await readFile(ctx.lockPath, 'utf8'), LOCK_FILE);
  const legacy = path.join(path.dirname(ctx.lockPath), LEGACY_LOCK_FILE);
  if (existsSync(legacy)) return parseLockfile(await readFile(legacy, 'utf8'), LEGACY_LOCK_FILE);
  return undefined;
}

export interface InstallRequest {
  add?: DepRef[];
  /** Direct dependencies to remove (identity, `owner/repo` or short name). */
  remove?: string[];
  /** Direct dependencies to resolve again; `all` for every one. */
  update?: string[] | 'all';
  /**
   * Tools to give to dependencies, on top of the ones they have: a direct dependency by identity, or
   * a new one, added for these tools only. Nothing is resolved again. Used to copy skills from one
   * tool to another.
   */
  give?: Array<{ dependency: string | DepRef; targets: Target[] }>;
  frozen?: boolean;
  targets?: Target[];
  legacySkillPaths?: boolean;
  /** Creates the manifest if it does not exist (case of `ahub add` in an empty project). */
  initName?: string;
}

export interface PackageReport {
  identity: string;
  name: string;
  version?: string;
  source: 'git' | 'local' | 'space';
  ref?: string;
  commit?: string;
  resolvedTag?: string;
  depth: number;
  direct: boolean;
  /** Change compared with the previous lockfile. */
  change: 'added' | 'updated' | 'unchanged';
  previousCommit?: string;
  targets: Target[];
  summary: PackageSummary;
  /** Online services the package would connect and that are left out, by name, as the manifest asks. */
  leftOut?: string[];
  /** What the update changes in the package, when the version installed can still be read. */
  changes?: PackageChanges;
}

export interface PreparedInstall {
  ctx: ProjectContext;
  /** The tools of the project, after the change. */
  targets: Target[];
  /**
   * The tools this change is for: those of the packages it names, brings, updates or removes. The
   * project may have others, which keep what they have.
   */
  appliesTo: Target[];
  packages: PackageReport[];
  removedPackages: string[];
  /** Their names, in the same order: an identity can be a number, in a private space. */
  removedNames: string[];
  /** Those that the request names, without what they had brought, and the tools they were for. */
  removedByName: Array<{ identity: string; targets: string[] }>;
  plan: DeployPlan;
  findings: Finding[];
  /** True if a critical finding forbids deployment without an explicit override. */
  blocked: boolean;
  executables: ExecutableNotice[];
  diagnostics: Diagnostic[];
  planHash: string;
  manifestText: string;
  manifestChanged: boolean;
  /** Internal, not serialisable. */
  internal: {
    prepared: PreparedDeploy;
    resolved: ResolvedPackage[];
    previousLock?: Lockfile;
    workDir: string;
    mcpConfigs: Record<string, unknown>;
    /** By package: the names given to what another one has under the same name. */
    given: Map<string, GivenNames>;
  };
}

/**
 * Tools for which installing this content writes something, in project scope. A package whose
 * only content no adapter can deploy for a tool (an agent for a tool without agents, a hook that
 * runs a script of the package) installs nothing there, whatever it declares.
 */
export function deployableTargets(content: PackageContent): Target[] {
  return SUPPORTED_TARGETS.filter((target) => {
    const res = ADAPTERS[target](content, { scope: 'project', packageSlug: slug(content.name) });
    return res.files.length + res.merges.length > 0;
  });
}

function slug(name: string): string {
  return (
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'pkg'
  );
}

/** Determines the targets: explicit option > manifest > detection (APM matrix). Fails closed otherwise. */
export function selectTargets(
  ctx: ProjectContext,
  explicit: Target[] | undefined,
  declared: string[] | undefined,
  diagnostics: Diagnostic[],
): Target[] {
  const supported = SUPPORTED_TARGETS as readonly string[];
  if (explicit && explicit.length > 0) return [...new Set(explicit)];
  if (declared && declared.length > 0) {
    if (declared.includes('all')) return [...SUPPORTED_TARGETS];
    const out: Target[] = [];
    for (const name of declared) {
      if (supported.includes(name)) out.push(name as Target);
      else
        diagnostics.push({
          code: 'TARGET_UNSUPPORTED',
          message: t('target "{0}" declared in apm.yml: no adapter in ahub, ignored', [name]),
        });
    }
    if (out.length > 0) return out;
  }
  const detected = detectTargets(ctx.root, ctx.scope);
  if (detected.length > 0) return detected;
  throw new AhubError(
    'NO_TARGET',
    t(
      'no AI assistant was recognized here. Name yours with --tool, for example: --tool claude. The names: {0}. For another assistant that reads .agents/skills (Windsurf, Kiro, Zed, Cline…): --tool agent-skills. In apm.yml, it is "targets:".',
      [NAMED_TARGETS.join(', ')],
    ),
  );
}

/** The address of an extension that the marketplace at `ref` lists (`./plugins/pdf`, `owner/repo`). */
function inside(ref: DepRef, choice: string): string {
  if (!choice.startsWith('./')) return choice;
  const folder = choice.slice(2);
  if (ref.kind === 'local') return `${withoutEnd(ref.localPath!, '/')}/${folder}`;
  return canonicalDepString({
    ...ref,
    virtualPath: ref.virtualPath ? `${ref.virtualPath}/${folder}` : folder,
  });
}

/** What to say of a repository that is only a marketplace, with the addresses of what it lists. */
function onlyAList(ref: DepRef, { name, choices = [] }: PackageContent): string | undefined {
  if (choices.length === 0) return undefined;
  const some = choices.slice(0, 5).map((c) => inside(ref, c));
  return t('{0} is a list of extensions: add the one you want by its address, for example {1}', [
    name,
    some.join(', ') + (choices.length > 5 ? '…' : ''),
  ]);
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x));
const isSupported = (name: string): boolean => (SUPPORTED_TARGETS as readonly string[]).includes(name);

/** The tools of a dependency among those of the project. */
const restricted = (base: Target[], ref: DepRef): Target[] =>
  ref.targets && ref.targets.length > 0 ? base.filter((t) => ref.targets!.includes(t)) : base;

/** Writes the tools `wanted` for a dependency, as a restriction of the project's when they differ. */
function restrictTo(manifestFile: ManifestFile, ref: DepRef, project: Target[], wanted: Target[]): void {
  // An empty set cannot be written (an OpenAPM restriction has at least one tool): a package
  // restricted to tools the project did not have keeps its restriction, which it now meets.
  if (wanted.length === 0 || sameSet(restricted(project, ref), wanted)) return;
  const next: DepRef = { ...ref };
  const kept = (ref.targets ?? []).filter((x) => !isSupported(x));
  if (sameSet(wanted, project) && kept.length === 0) delete next.targets;
  else next.targets = [...project.filter((x) => wanted.includes(x)), ...kept];
  manifestFile.setApmDependency(next);
}

/**
 * Gives tools to some dependencies, on top of the ones they have (`fresh`: added by this request,
 * they have none yet). The project's `targets` gain the tools it did not have, and every other
 * dependency keeps its own. Returns the project's targets.
 */
function giveTargets(
  ctx: ProjectContext,
  manifestFile: ManifestFile,
  gifts: Map<string, Target[]>,
  fresh: Set<string>,
  diagnostics: Diagnostic[],
): Target[] {
  const manifest = manifestFile.manifest;
  const given = [...new Set([...gifts.values()].flat())];
  let before: Target[] = [];
  try {
    before = selectTargets(ctx, undefined, manifest.targets, diagnostics);
  } catch (e) {
    if (!(e instanceof AhubError && e.code === 'NO_TARGET')) throw e;
  }
  const after = [...before, ...given.filter((x) => !before.includes(x))];
  if (after.length > before.length && !manifest.targets?.includes('all')) {
    const others = (manifest.targets ?? []).filter((d) => !isSupported(d));
    manifestFile.setTargets([...after, ...others]);
  }
  for (const ref of [...manifest.apm]) {
    const id = depIdentity(ref);
    const has = fresh.has(id) ? [] : restricted(before, ref);
    const more = gifts.get(id) ?? [];
    restrictTo(manifestFile, ref, after, [...has, ...more.filter((x) => !has.includes(x))]);
  }
  return after;
}

/**
 * Applies the tools chosen with --tool to the packages a command names (`all`: every direct
 * dependency), and writes that choice in the manifest so that a later `install` reproduces it:
 * the project's `targets` gain the chosen tools (or become them, for `all`), and a dependency
 * whose tools differ from the project's gets its own `targets:` restriction (OpenAPM §4.3.2,
 * intersection with the project's targets). The other packages keep the tools they had.
 * Returns the project's targets.
 */
function chooseTargets(
  ctx: ProjectContext,
  manifestFile: ManifestFile,
  chosen: Target[],
  named: Set<string> | 'all',
  diagnostics: Diagnostic[],
): Target[] {
  const manifest = manifestFile.manifest;
  let before: Target[] = [];
  try {
    before = selectTargets(ctx, undefined, manifest.targets, diagnostics);
  } catch (e) {
    if (!(e instanceof AhubError && e.code === 'NO_TARGET')) throw e;
  }
  // With no tool before, nothing was deployable: every package takes the chosen tools.
  const all = named === 'all' || before.length === 0;
  const after: Target[] = all ? [...chosen] : [...before, ...chosen.filter((t) => !before.includes(t))];

  const declared = manifest.targets;
  if (!declared?.includes('all') || all) {
    // Targets ahub has no adapter for are kept: other tools may read them.
    const others = (declared ?? []).filter((d) => !isSupported(d) && d !== 'all');
    const next = [...after, ...others];
    if (!declared || !sameSet(declared, next)) manifestFile.setTargets(next);
  }

  for (const ref of [...manifest.apm]) {
    const wanted = all || named.has(depIdentity(ref)) ? chosen : restricted(before, ref);
    restrictTo(manifestFile, ref, after, wanted);
  }
  return after;
}

function priorStates(lock: Lockfile | undefined): PriorPackageState[] {
  if (!lock) return [];
  return lock.dependencies.map((e) => {
    const files: Record<string, string> = {};
    for (const f of e.deployed_files ?? []) files[f] = e.deployed_file_hashes?.[f] ?? '';
    return { identity: entryIdentity(e), files, merged: e['x-ahub']?.merged ?? [] };
  });
}

/** Whether everything that an entry of the lockfile put in the project is still there. */
const isInPlace = (root: string, entry: LockEntry): boolean =>
  [...(entry.deployed_files ?? []), ...(entry['x-ahub']?.merged ?? []).map((m) => m.path)].every((file) =>
    existsSync(path.join(root, file)),
  );

/** Whether the hooks, or the MCP servers, that a package gives a tool are all in its files already. */
async function holds(
  root: string,
  res: AdapterResult,
  kind: ExecutableNotice['kind'],
  prev: LockEntry | undefined,
): Promise<boolean> {
  const onDisk = (file: string) => readFile(path.join(root, file)).catch(() => undefined);
  for (const op of kind === 'hook' ? res.files.filter((f) => f.primitive === 'hook') : [])
    if (!(await onDisk(op.path))?.equals(op.bytes)) return false;
  for (const op of res.merges) {
    if (op.kind !== (kind === 'hook' ? 'hooks' : 'mcp')) continue;
    const recorded = prev?.['x-ahub']?.merged?.find((m) => m.path === op.path)?.entries;
    if (writesEntries((await onDisk(op.path))?.toString('utf8'), op.format, op.entries, recorded))
      return false;
  }
  return true;
}

/**
 * Prepares an installation without writing anything: resolution, reading of the packages,
 * security scan, deployment plan. The result is what is shown to
 * the user before confirmation.
 */
export async function prepareInstall(
  ctx: ProjectContext,
  req: InstallRequest = {},
): Promise<PreparedInstall> {
  const diagnostics: Diagnostic[] = [];
  let manifestFile = await loadManifest(ctx);
  const originalText = manifestFile?.toString();
  if (!manifestFile) {
    if (!req.initName) {
      throw new AhubError(
        'NOT_FOUND',
        t('no {0} in {1}. Run "ahub init" or "ahub add <package>".', [
          MANIFEST_FILE,
          path.dirname(ctx.manifestPath),
        ]),
      );
    }
    const init: { name: string; targets?: string[] } = { name: req.initName };
    if (req.targets && req.targets.length > 0) init.targets = req.targets;
    manifestFile = ManifestFile.create(init);
  }
  diagnostics.push(...manifestFile.manifest.diagnostics);
  const previousLock = await loadLock(ctx);
  if (req.frozen && !previousLock) {
    throw new AhubError('LOCK_MISMATCH', t('frozen install requested, but {0} is missing', [LOCK_FILE]));
  }

  const refresh = new Set<string>();
  for (const ref of req.add ?? []) {
    // Before it is written: the manifest then says where the repository ends.
    await settleRepository(ref, ctx.git).catch((e: unknown) => {
      throw duringInstall(e, { identities: [depIdentity(ref)] });
    });
    manifestFile.setApmDependency(ref);
    refresh.add(depIdentity(ref));
  }
  // By the name the lockfile gives too: it is the one listed, and apm names a single file its own way.
  const direct = (query: string): DepRef | undefined => {
    const found = manifestFile.findDependency(query);
    if (found) return found;
    const ids = new Set(
      (previousLock?.dependencies ?? []).filter((e) => e.name === query).map((e) => entryIdentity(e)),
    );
    const deps = manifestFile.manifest.apm.filter((d) => ids.has(depIdentity(d)));
    return deps.length === 1 ? deps[0] : undefined;
  };
  const toRemove = new Set<string>();
  for (const query of req.remove ?? []) {
    const dep = direct(query);
    if (!dep)
      throw new AhubError('NOT_FOUND', t('"{0}" is not a direct dependency of this project', [query]), {
        query,
      });
    manifestFile.removeApmDependency(depIdentity(dep));
    toRemove.add(depIdentity(dep));
  }
  let refreshAll = false;
  if (req.update === 'all') refreshAll = true;
  else {
    for (const query of req.update ?? []) {
      const dep = direct(query);
      if (!dep)
        throw new AhubError('NOT_FOUND', t('"{0}" is not a direct dependency of this project', [query]), {
          query,
        });
      refresh.add(depIdentity(dep));
    }
  }

  const gifts = new Map<string, Target[]>();
  const fresh = new Set<string>();
  for (const { dependency, targets: more } of req.give ?? []) {
    const id = typeof dependency === 'string' ? dependency : depIdentity(dependency);
    if (!manifestFile.manifest.apm.some((d) => depIdentity(d) === id)) {
      if (typeof dependency === 'string')
        throw new AhubError('NOT_FOUND', t('"{0}" is not a direct dependency of this project', [id]), {
          query: id,
        });
      await settleRepository(dependency, ctx.git);
      manifestFile.setApmDependency(dependency);
      fresh.add(id);
    }
    gifts.set(id, [...new Set([...(gifts.get(id) ?? []), ...more])]);
  }

  const manifest = manifestFile.manifest;
  // --tool concerns the packages the command names (add, update <names>), or all of them
  // (install, update): the others keep their tools. Nothing to choose for a removal.
  const chosen = req.targets && req.targets.length > 0 ? [...new Set(req.targets)] : undefined;
  const named: Set<string> | 'all' | undefined = !chosen
    ? undefined
    : refreshAll || (!req.add?.length && !req.update?.length && !req.remove?.length)
      ? 'all'
      : refresh.size > 0
        ? refresh
        : undefined;
  const targets =
    gifts.size > 0
      ? giveTargets(ctx, manifestFile, gifts, fresh, diagnostics)
      : named
        ? chooseTargets(ctx, manifestFile, chosen!, named, diagnostics)
        : selectTargets(ctx, undefined, manifest.targets, diagnostics);
  // Written down: recognized only as long as no other assistant is, it would lose its skills to the next one.
  if (!manifest.targets && sameSet(targets, ['agent-skills']) && manifest.apm.length > 0)
    manifestFile.setTargets(targets);
  const locked = new Map<string, LockEntry>();
  for (const e of previousLock?.dependencies ?? []) locked.set(entryIdentity(e), e);
  // Plugins that apm put in place: nothing here could update or remove them.
  const ofApm = new Set([...locked].filter(([, e]) => e.native_plugin).map(([id]) => id));
  const leaveToApm = (id: string): void => {
    if (!ofApm.has(id)) return;
    throw new AhubError(
      'UNSUPPORTED',
      t('"{0}" was installed as a plugin by the apm tool: use apm to update or remove it', [
        locked.get(id)?.name ?? id,
      ]),
      { identity: id },
    );
  };
  refresh.forEach(leaveToApm);

  const workDir = await mkdtemp(path.join(os.tmpdir(), 'ahub-work-'));
  /** What is being read, for an error to say what it is about. */
  const about: FailedInstall = { targets: chosen ?? targets };
  try {
    const { packages: resolved, diagnostics: rd } = await resolveAll(manifest, {
      git: ctx.git,
      projectRoot: ctx.scope === 'user' ? path.dirname(ctx.manifestPath) : ctx.root,
      home: ctx.home,
      workDir,
      locked,
      refresh: !refreshAll
        ? refresh
        : ofApm.size === 0
          ? 'all'
          : new Set([...locked.keys(), ...manifest.apm.map(depIdentity)].filter((id) => !ofApm.has(id))),
      ...(ctx.now ? { now: ctx.now } : {}),
      ...(req.frozen ? { frozen: true } : {}),
      ...(ctx.spaces ? { spaces: ctx.spaces } : {}),
      ...(ctx.limits ? { limits: ctx.limits } : {}),
      named: new Set([...refresh, ...gifts.keys()]),
      inPlace: async (entry) => isInPlace(ctx.root, entry),
    });
    diagnostics.push(...rd);
    // Added by its number alone: its name is written next to it, for those who read the manifest.
    for (const ref of req.add ?? []) {
      const found = resolved.find((x) => x.source === 'space' && x.identity === depIdentity(ref));
      if (found && !ref.label) manifestFile.setApmDependency(found.ref);
    }

    const works: Array<
      NamedPackage & {
        built: AdapterResult;
        before: GivenNames;
        report: PackageReport;
        /** What its content calls for, whatever the tool. */
        remarks: Diagnostic[];
        /** Recorded as it is, for each of its tools. */
        settled: boolean;
      }
    > = [];
    const reports: PackageReport[] = [];
    const executables: ExecutableNotice[] = [];
    const scanInputs: Array<{ path: string; bytes: Buffer }> = [];
    const mcpConfigs: Record<string, unknown> = Object.create(null) as Record<string, unknown>;

    const targetsById = new Map<string, Target[]>();
    const unconnected = new Set<string>();
    const askedFor = whoAsked(resolved);
    for (const pkg of resolved) {
      about.identities = [askedFor(pkg.identity)];
      // A transitive package goes to the tools of the package that brought it in.
      let pkgTargets = (pkg.depth > 1 && pkg.resolvedBy && targetsById.get(pkg.resolvedBy)) || targets;
      if (pkg.ref.targets && pkg.ref.targets.length > 0) {
        pkgTargets = pkgTargets.filter((t) => pkg.ref.targets!.includes(t));
      }
      targetsById.set(pkg.identity, pkgTargets);
      // Without its online services, neither are those of the packages it brings in.
      if (
        pkg.ref.connections === false ||
        (pkg.depth > 1 && pkg.resolvedBy && unconnected.has(pkg.resolvedBy))
      )
        unconnected.add(pkg.identity);
      const { content, left } = unconnected.has(pkg.identity)
        ? withoutConnections(pkg.content)
        : { content: pkg.content, left: [] };
      if (pkg.ref.skills && pkg.ref.skills.length > 0) {
        const available = pkg.content.skills.map((s) => s.name);
        if (!pkg.ref.skills.some((s) => available.includes(s))) {
          // req-mf-022: an unsatisfied selection is never a removal request.
          throw new AhubError(
            'RESOLUTION_FAILED',
            t('{0}: none of the requested skills ({1}) exists. Available: {2}.', [
              pkg.identity,
              pkg.ref.skills.join(', '),
              available.join(', ') || t('none'),
            ]),
            { identity: pkg.identity, requested: pkg.ref.skills, available },
          );
        }
      }
      const prev = locked.get(pkg.identity);
      const other = {
        git: prev?.resolved_commit !== pkg.commit,
        local: prev?.content_hash !== pkg.contentHash,
        space: prev?.resolved_hash !== pkg.contentHash,
      }[pkg.source];
      const change: PackageReport['change'] = !prev ? 'added' : other ? 'updated' : 'unchanged';
      const had = prev?.['x-ahub']?.targets;
      if (pkg.held && had && pkgTargets.some((x) => !had.includes(x))) {
        pkgTargets = pkgTargets.filter((x) => had.includes(x));
        targetsById.set(pkg.identity, pkgTargets);
        diagnostics.push({
          code: 'TARGET_NOT_ACCEPTED',
          message: t('{0}: not installed for other tools, your private space "{1}" does not accept it', [
            pkg.identity,
            refusedBy(pkg.ref, ctx.limits)?.name,
          ]),
        });
      }
      if (change !== 'unchanged') leaveToApm(pkg.identity);
      if (prev?.native_plugin) pkgTargets = pkgTargets.filter((x) => !prev.native_declared?.includes(x));
      const prevTargets = change === 'unchanged' ? (prev?.['x-ahub']?.targets ?? []) : [];
      const owner = pkg.ref.repoUrl?.split('/').at(-2) ?? pkg.ref.space;
      const sharedFolder = slug(owner ? `${owner}-${pkg.content.name}` : pkg.content.name);
      /** The tools that get no automation of the package, or not all of them, or none of its workflows or services. */
      let without: Record<'hooks' | 'someHooks' | 'workflows' | 'services', Target[]>;
      /** What the package gives its tools, with the names of what it brings. */
      const build = async (names: GivenNames): Promise<AdapterResult> => {
        const built: AdapterResult = { files: [], merges: [], executables: [], diagnostics: [] };
        const { files } = built;
        without = { hooks: [], someHooks: [], workflows: [], services: [] };
        const named = withNames(content, names);
        const { content: marked, marks } = markShared(named);
        for (const target of pkgTargets) {
          const res = ADAPTERS[target](marked, {
            scope: ctx.scope,
            exists: (rel) => existsSync(path.join(ctx.root, rel)),
            packageSlug: slug(pkg.content.name),
            targets: pkgTargets,
            ...(req.legacySkillPaths ? { legacySkillPaths: true } : {}),
            ...(pkg.ref.skills ? { skillSubset: pkg.ref.skills.map((s) => names.skills?.[s] ?? s) } : {}),
          });
          files.push(...res.files);
          built.merges.push(...res.merges);
          const inPlace = {
            hook: prevTargets.includes(target) && (await holds(ctx.root, res, 'hook', prev)),
            mcp: prevTargets.includes(target) && (await holds(ctx.root, res, 'mcp', prev)),
          };
          built.executables.push(
            ...res.executables.map((e) => ({
              ...e,
              package: pkg.identity,
              alreadyInstalled: inPlace[e.kind],
            })),
          );
          built.diagnostics.push(...res.diagnostics);
          if (prevTargets.includes(target)) continue;
          if (res.diagnostics.some((d) => d.code.startsWith('HOOK_')))
            without[res.executables.some((e) => e.kind === 'hook') ? 'someHooks' : 'hooks'].push(target);
          if (content.workflows.length > 0 && !res.files.some((f) => f.primitive === 'workflow'))
            without.workflows.push(target);
          if (res.diagnostics.some((d) => d.code === 'MCP_TARGET_UNSUPPORTED')) without.services.push(target);
        }
        const shared = placeShared(named, marks, files, sharedFolder, ctx.scope);
        // Each tool writes an agent or a command its own way. Where apm takes part too, a file of the same
        // version that is as recorded stays as it is: apm takes ours for an edit made by hand.
        if (previousLock?.apm_version && change === 'unchanged')
          for (const op of files) {
            const recorded = prev?.deployed_file_hashes?.[op.path];
            const onDisk = recorded && (await readFile(path.join(ctx.root, op.path)).catch(() => undefined));
            if (onDisk && fileHash(onDisk) === recorded) op.bytes = onDisk;
          }
        // The texts written by apm name its own copy of the package.
        if (files.some((op) => op.bytes.includes(`/${path.posix.basename(SHARED_FOLDER)}/${sharedFolder}/`)))
          files.push(...shared);
        writeNames(files, content, names);
        // Taking a package over as a plugin, apm leaves our skills on the disk: what they name stays too.
        if (prev?.native_plugin && change === 'unchanged')
          for (const file of prev.deployed_files ?? []) {
            if (!file.startsWith(`${SHARED_FOLDER}/`) || files.some((op) => op.path === file)) continue;
            const bytes = await readFile(path.join(ctx.root, file)).catch(() => undefined);
            const target = SUPPORTED_TARGETS.find((x) => prev.native_declared?.includes(x));
            if (bytes && target) files.push({ path: file, bytes, primitive: 'skill', target });
          }
        return built;
      };
      // A private space is told apart by its name, without the characters drawn at random.
      const publisher = pkg.ref.space?.replace(/-[0-9a-f]{8}$/, '') ?? owner;
      const before = keptNames(prev?.['x-ahub']?.renamed, content, publisher);
      const built = await build(before);
      if (change !== 'unchanged' && pkgTargets.length > 0 && built.files.length + built.merges.length === 0) {
        const list = onlyAList(pkg.ref, pkg.content);
        // Nothing to write down for a list that was just asked for: one of its extensions is wanted.
        if (list && change === 'added' && pkg.depth === 1 && req.add?.length)
          throw new AhubError('PACKAGE_INVALID', list);
        const message =
          list ??
          t('{0}: nothing to install for {1}: none of its content can be deployed for these tools.', [
            pkg.content.name,
            pkgTargets.join(', '),
          ]);
        diagnostics.push({ code: 'PACKAGE_NOTHING_TO_INSTALL', message });
      } else {
        // In plain words: the details, meant for authors, are in the other diagnostics.
        const say = (tools: Target[], message: string): void => {
          if (tools.length > 0) diagnostics.push({ code: 'PARTS_NOT_INSTALLED_NOTICE', message });
        };
        const { hooks, someHooks, workflows, services } = without!;
        const about = (tools: Target[]): string[] => [pkg.content.name, tools.map(targetName).join(', ')];
        say(
          hooks,
          t('{0}: its automations (what it does by itself) are not installed for {1}.', about(hooks)),
        );
        say(
          someHooks,
          t(
            '{0}: some of its automations (what it does by itself) are not installed for {1}.',
            about(someHooks),
          ),
        );
        say(
          workflows,
          t(
            '{0}: its workflows (several agents that work in turn) only exist in Claude Code; not installed for {1}.',
            about(workflows),
          ),
        );
        say(
          services,
          t(
            '{0}: the services it connects to (MCP servers) are not set up for {1}: add them in the settings of the assistant.',
            about(services),
          ),
        );
      }
      for (const f of pkg.content.sourceFiles)
        scanInputs.push({ path: `${pkg.content.name}/${f.relPath}`, bytes: f.bytes });
      for (const m of content.mcp) if (m.registry === false) mcpConfigs[m.name] = { ...m };

      const report: PackageReport = {
        identity: pkg.identity,
        name: pkg.content.name,
        source: pkg.source,
        depth: pkg.depth,
        direct: pkg.depth === 1,
        change,
        targets: pkgTargets,
        summary: summarizePackage(content),
      };
      if (left.length > 0) report.leftOut = left;
      if (pkg.content.version) report.version = pkg.content.version;
      if (pkg.ref.ref) report.ref = pkg.ref.ref;
      if (pkg.commit) report.commit = pkg.commit;
      if (pkg.resolvedTag) report.resolvedTag = pkg.resolvedTag;
      if (prev?.resolved_commit && prev.resolved_commit !== pkg.commit)
        report.previousCommit = prev.resolved_commit;
      if (change === 'updated' && prev) {
        const before = await readEarlierVersion(pkg.ref, prev, {
          git: ctx.git,
          workDir,
          ...(ctx.spaces ? { spaces: ctx.spaces } : {}),
        });
        if (before) {
          report.changes = describeChanges(before, pkg.content);
          const url =
            pkg.source === 'git' && compareUrl(pkg.ref.repoUrl!, report.previousCommit!, pkg.commit!);
          if (url) report.changes.compareUrl = url;
        }
      }
      reports.push(report);
      const work: (typeof works)[number] = {
        content,
        ...(publisher ? { owner: publisher } : {}),
        given: before,
        before,
        built,
        files: built.files,
        held: new Set(prev?.deployed_files),
        report,
        remarks: pkg.content.diagnostics
          // A service that is left out anyway: that its address is missing changes nothing.
          .filter(
            (d) =>
              !(
                unconnected.has(pkg.identity) && /^MCP_(?:ADDRESS_MISSING|VALUE_NEEDED_NOTICE)$/.test(d.code)
              ),
          )
          .map((d) => ({ ...d, message: t('{0}: {1}', [pkg.content.name, d.message]) })),
        settled: change === 'unchanged' && pkgTargets.every((x) => prevTargets.includes(x)),
        build: async (names) => (work.built = await build(names)).files,
      };
      works.push(work);
    }

    // From here on, an error is about what changes, unless it says better.
    const changing = new Set(
      reports.filter((r) => r.change !== 'unchanged').map((r) => askedFor(r.identity)),
    );
    about.identities = changing.size === 1 ? [...changing] : [];
    await settleNames(works);
    const given = new Map<string, GivenNames>();
    const renamed: string[] = [];
    const ops: PackageOps[] = [];
    for (const { content, built, before, given: names, report } of works) {
      const { identity, name } = report;
      ops.push({ identity, name, files: built.files, merges: built.merges });
      executables.push(...built.executables);
      if (Object.keys(names).length === 0) continue;
      given.set(identity, names);
      report.summary = summarizePackage(withNames(content, names));
      renamed.push(...newNames(names, before));
    }
    // The names show in the list of files: a few are enough to understand.
    const shown = renamed.slice(0, renamed.length > 6 ? 5 : 6).join(', ');
    const more = renamed.length - 5;
    if (renamed.length > 0)
      diagnostics.push({
        code: 'RENAMED_NOTICE',
        message:
          renamed.length > 6
            ? t('Some names were already taken, so others are used: {0}, and {1} more.', [shown, more])
            : t('Some names were already taken, so others are used: {0}.', [shown]),
      });

    const findings = await scanFilesInTurns(scanInputs);
    // A plain `install` puts everything back, `add` the packages it names. Otherwise, what was edited by
    // hand stays as it is where nothing new has to be written.
    const replay = !req.add?.length && !req.remove?.length && !req.update?.length && gifts.size === 0;
    const wanted = new Set([...(req.add ?? []).map(depIdentity), ...gifts.keys()]);
    const spared = new Set(replay ? [] : reports.map((r) => r.identity).filter((id) => !wanted.has(id)));
    const prepared = await prepareDeploy(ctx.root, ops, priorStates(previousLock), spared).catch(
      (e: unknown) => {
        // Two packages in each other's way: the one that was already there is not at fault.
        const known = failedInstall(e);
        const both = new Set((known.identities ?? []).map(askedFor));
        if (both.size > 0) known.identities = [...both].filter((id) => changing.has(id));
        throw e;
      },
    );
    const resolvedIds = new Set(resolved.map((p) => p.identity));
    const removedPackages = [...locked.keys()].filter((id) => !resolvedIds.has(id));
    const namedIds = new Set([...refresh, ...gifts.keys()]);
    removedPackages.forEach(leaveToApm);
    // What was said when a package was installed is not said again when another one changes. In a project
    // that was just cloned, a package is recorded but not there yet: it has its say.
    const there = (w: (typeof works)[number]): boolean =>
      w.settled &&
      !namedIds.has(w.report.identity) &&
      w.built.executables.every((e) => e.alreadyInstalled) &&
      prepared.plan.files.every((f) => f.action === 'unchanged' || !f.owners.includes(w.report.identity));
    const silent = works.filter(there);
    const elsewhere = silent.length < works.length || removedPackages.length > 0;
    for (const w of works)
      if (!elsewhere || !silent.includes(w)) diagnostics.push(...w.remarks, ...w.built.diagnostics);
    const manifestText = manifestFile.toString();
    const concerned = new Set<string>(
      namedIds.size > 0
        ? reports.filter((r) => namedIds.has(r.identity)).flatMap((r) => gifts.get(r.identity) ?? r.targets)
        : [
            ...reports.filter((r) => r.change !== 'unchanged').flatMap((r) => r.targets),
            ...removedPackages.flatMap((id) => locked.get(id)?.['x-ahub']?.targets ?? []),
          ],
    );

    return {
      ctx,
      targets,
      appliesTo: concerned.size > 0 ? SUPPORTED_TARGETS.filter((x) => concerned.has(x)) : targets,
      packages: reports,
      removedPackages,
      removedNames: removedPackages.map((id) => locked.get(id)?.name ?? id.split('/').at(-1) ?? id),
      removedByName: removedPackages
        .filter((id) => toRemove.has(id))
        .map((identity) => ({ identity, targets: locked.get(identity)?.['x-ahub']?.targets ?? [] })),
      plan: prepared.plan,
      findings,
      blocked: hasBlocking(findings),
      executables,
      diagnostics: dedupeDiagnostics(diagnostics),
      planHash: planFingerprint(prepared.plan, {
        findings: findings.map((f) => [f.ruleId, f.path, f.line]),
        executables: executables.map((e) => [e.kind, e.target, e.name, e.detail, e.command]),
        packages: reports.map((r) => [r.identity, r.commit ?? null]),
      }),
      manifestText,
      manifestChanged: manifestText !== originalText,
      internal: { prepared, resolved, workDir, mcpConfigs, given, ...(previousLock ? { previousLock } : {}) },
    };
  } catch (e) {
    await rm(workDir, { recursive: true, force: true });
    throw duringInstall(e, about);
  }
}

/** Tells which package of the manifest brings a package, itself most of the time. */
function whoAsked(resolved: ResolvedPackage[]): (identity: string) => string {
  const byId = new Map(resolved.map((p) => [p.identity, p]));
  return (identity) => {
    let id = identity;
    // Bounded: two packages can name each other.
    for (let i = 0; i < resolved.length; i++) {
      const pkg = byId.get(id);
      if (!pkg?.resolvedBy || pkg.depth === 1) break;
      id = pkg.resolvedBy;
    }
    return id;
  };
}

/**
 * The packages that a refusal is about, among those the person asked for: where the security check found
 * a serious problem (`scan`), or whose files are in the way (`files`). Without a reason, or when nothing
 * says which one, the only one that changes.
 */
export function concernedPackages(p: PreparedInstall, why?: 'scan' | 'files'): PackageReport[] {
  const askedFor = whoAsked(p.internal.resolved);
  const changing = p.packages.filter((r) => r.change !== 'unchanged');
  const about = changing.filter((r) =>
    why === 'scan'
      ? p.findings.some((f) => f.severity === 'critical' && f.path.startsWith(`${r.name}/`))
      : why === 'files' && p.plan.files.some((f) => f.action === 'conflict' && f.owners.includes(r.identity)),
  );
  const ids = new Set((about.length > 0 ? about : changing).map((r) => askedFor(r.identity)));
  if (about.length === 0 && ids.size > 1) return [];
  return p.packages.filter((r) => ids.has(r.identity));
}

function dedupeDiagnostics(list: Diagnostic[]): Diagnostic[] {
  const seen = new Set<string>();
  return list.filter((d) => {
    const key = `${d.code}\u0000${d.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export async function discardInstall(prepared: PreparedInstall): Promise<void> {
  await rm(prepared.internal.workDir, { recursive: true, force: true });
}

export interface InstallOptions extends ApplyOptions {
  /** Explicit override of the refusal on a critical finding. */
  allowUnsafe?: boolean;
}

export interface InstallResult extends ApplyResult {
  lockfile: Lockfile;
}

/** What the apm tool records about the files of one commit: no longer true for another. */
const APM_COMMIT_FIELDS = [
  'carried_licenses',
  'exec_allowed_types',
  'exec_status',
  'package_targets',
  'skill_paths',
];

/** The files and MCP servers of each package, in a form to compare. */
const ownership = (lock: Lockfile): string =>
  stableStringify([
    lock.dependencies.map((e) => [entryIdentity(e), e.deployed_file_hashes ?? {}]).sort(),
    lock.mcp_target_servers ?? {},
  ]);

/** Applies a prepared installation, then writes the manifest and the lockfile. */
export async function applyInstall(p: PreparedInstall, opts: InstallOptions = {}): Promise<InstallResult> {
  const { ctx } = p;
  try {
    if (p.blocked && !opts.allowUnsafe) {
      throw new AhubError(
        'SCAN_BLOCKED',
        t(
          'the security scan found critical findings: deployment refused (explicit override: --allow-unsafe)',
        ),
        {
          findings: p.findings.filter((f) => f.severity === 'critical'),
        },
      );
    }
    const fileConflicts = p.plan.conflicts.filter((c) => c.reason !== 'merge');
    const uncovered = fileConflicts.filter(
      (c) => !(opts.overwrite === 'all' || (opts.overwrite instanceof Set && opts.overwrite.has(c.path))),
    );
    if (uncovered.length > 0) {
      throw new AhubError(
        'FILE_MODIFIED',
        t('{0} file(s) edited by hand or unmanaged: nothing was written', [uncovered.length]),
        { conflicts: uncovered },
      );
    }

    const applied = await applyDeploy(p.internal.prepared, opts);
    const previous = p.internal.previousLock;
    const prevById = new Map<string, LockEntry>();
    for (const e of previous?.dependencies ?? []) prevById.set(entryIdentity(e), e);

    const lock: Lockfile = { ...(previous ?? emptyLockfile()), dependencies: [] };
    const mcpNames = new Set<string>();
    const mcpByTarget: Record<string, Set<string>> = {};
    for (const pkg of p.internal.resolved) {
      const record = p.internal.prepared.records.get(pkg.identity)!;
      const report = p.packages.find((r) => r.identity === pkg.identity)!;
      // Unknown fields of the previous entry are kept (req-lk-011).
      const prev = prevById.get(pkg.identity);
      const entry: LockEntry = { ...(prev ?? {}) };
      const sameCommit = pkg.source === 'git' && prev?.resolved_commit === pkg.commit;
      if (!sameCommit) for (const k of APM_COMMIT_FIELDS) delete entry[k];
      for (const k of [
        'resolved_ref',
        'resolved_commit',
        'tree_sha256',
        'constraint',
        'resolved_tag',
        'resolved_at',
        'virtual_path',
        'is_virtual',
        'source',
        'local_path',
        'content_hash',
        'resolved_url',
        'resolved_hash',
        'resolved_by',
        'is_dev',
        'skill_subset',
        'alias',
        'version',
        'declared_license',
      ]) {
        delete entry[k];
      }
      if (pkg.source === 'git') {
        // Host apart, as the apm tool writes and looks for it.
        const [host, ...repo] = pkg.ref.repoUrl!.split('/');
        entry.host = host!;
        entry.repo_url = repo.join('/');
        if (pkg.ref.port) entry.port = pkg.ref.port;
        if (pkg.resolvedRef !== undefined) entry.resolved_ref = pkg.resolvedRef;
        entry.resolved_commit = pkg.commit!;
        if (!pkg.ref.virtualPath) entry.tree_sha256 = pkg.packageSha256!;
        // Only apm can write the hash of its own copy of the package, to which it adds and changes files:
        // it reads none as nothing to check, and another one as tampering.
        if (sameCommit && prev?.content_hash) entry.content_hash = prev.content_hash;
        if (pkg.constraint) entry.constraint = pkg.constraint;
        if (pkg.resolvedTag) entry.resolved_tag = pkg.resolvedTag;
        if (pkg.resolvedAt) entry.resolved_at = pkg.resolvedAt;
        if (pkg.ref.virtualPath) {
          entry.virtual_path = pkg.ref.virtualPath;
          entry.is_virtual = true;
        }
      } else if (pkg.source === 'space') {
        entry.source = 'registry';
        entry.repo_url = `${pkg.ref.space}/${pkg.ref.extension}`;
        entry.resolved_url = spaceFilesUrl(pkg.ref);
        entry.resolved_hash = pkg.contentHash!;
        // The lockfile has no room for the longer names of a SHA-256 repository.
        if (pkg.commit?.length === 40) entry.resolved_commit = pkg.commit;
      } else {
        entry.source = 'local';
        entry.local_path = pkg.localPath!;
        entry.content_hash = pkg.contentHash!;
        // The spec only requires it for git, but the apm tool (0.35.0) refuses a lockfile whose
        // local entry has no `repo_url`; it writes `_local/<folder>` itself.
        entry.repo_url = `_local/${path.basename(pkg.dir)}`;
      }
      entry.name = pkg.content.name;
      if (pkg.content.version) entry.version = pkg.content.version;
      if (pkg.content.license) entry.declared_license = pkg.content.license;
      entry.depth = pkg.depth;
      if (pkg.resolvedBy) entry.resolved_by = pkg.resolvedBy;
      if (pkg.isDev) entry.is_dev = true;
      entry.package_type = pkg.content.packageType;
      if (pkg.ref.alias) entry.alias = pkg.ref.alias;
      if (pkg.ref.skills) entry.skill_subset = pkg.ref.skills;
      entry.deployed_files = Object.keys(record.files).sort();
      entry.deployed_file_hashes = record.files;
      const ext: NonNullable<LockEntry['x-ahub']> = { targets: report.targets };
      if (pkg.source === 'git' && pkg.ref.virtualPath) ext.tree_sha256 = pkg.packageSha256!;
      if (record.merged.length > 0) ext.merged = record.merged;
      const renamed = p.internal.given.get(pkg.identity);
      if (renamed) ext.renamed = renamed;
      entry['x-ahub'] = ext;
      for (const m of record.merged) {
        if (m.kind !== 'mcp') continue;
        for (const e of m.entries) {
          if (e.type === 'ensure') continue; // `$schema` of a new file, not a server
          // An entry of a list (Mistral Vibe) holds its name; the others are filed under it.
          const server =
            e.type === 'append' ? (e.value as { name: string }).name : e.keyPath[e.keyPath.length - 1]!;
          mcpNames.add(server);
          (mcpByTarget[m.target] ??= new Set()).add(server);
        }
      }
      lock.dependencies.push(entry);
    }
    // Servers of the plugins that apm put in place: they stay in its record.
    const kept = new Set(lock.dependencies.filter((e) => e.native_plugin).map((e) => e.name));
    const provenance = (previous?.mcp_config_provenance ?? {}) as Record<string, string>;
    const ofPlugins = Object.keys(provenance).filter((n) => kept.has(provenance[n]!));
    ofPlugins.forEach((n) => mcpNames.add(n));
    if (previous?.mcp_config_provenance !== undefined)
      lock.mcp_config_provenance = Object.fromEntries(ofPlugins.map((n) => [n, provenance[n]]));

    if (mcpNames.size > 0) {
      lock.mcp_servers = [...mcpNames].sort();
      lock.mcp_configs = Object.fromEntries(
        [...mcpNames].sort().map((n) => [n, p.internal.mcpConfigs[n] ?? previous?.mcp_configs?.[n] ?? {}]),
      );
      // Read by apm to know which MCP entries are managed, so as not to take them for the user's own.
      lock.mcp_target_servers = Object.fromEntries(
        Object.keys(mcpByTarget)
          .sort()
          .map((t) => [t, [...mcpByTarget[t]!].sort()]),
      );
    } else {
      delete lock.mcp_servers;
      delete lock.mcp_configs;
      delete lock.mcp_target_servers;
    }

    // Second record, by the apm tool, of who owns each file. It is rebuilt from the entries when
    // absent: better none than one that ignores what was just written or removed.
    if (previous?.deployments !== undefined && ownership(lock) !== ownership(previous))
      delete lock.deployments;

    await mkdir(path.dirname(ctx.manifestPath), { recursive: true });
    if (p.manifestChanged) await writeFile(ctx.manifestPath, p.manifestText);
    await writeFile(ctx.lockPath, serializeLockfile(lock, previous));
    return { ...applied, lockfile: lock };
  } catch (e) {
    throw duringInstall(e, {
      identities: concernedPackages(p).map((r) => r.identity),
      targets: p.appliesTo,
    });
  } finally {
    await discardInstall(p);
  }
}

export interface InstalledPackage {
  identity: string;
  name: string;
  version?: string;
  source: 'git' | 'local' | 'space';
  ref?: string;
  commit?: string;
  resolvedTag?: string;
  direct: boolean;
  targets: string[];
  files: string[];
  mergedFiles: string[];
}

export function listInstalled(lock: Lockfile | undefined): InstalledPackage[] {
  return (lock?.dependencies ?? []).map((e) => {
    const p: InstalledPackage = {
      identity: entryIdentity(e),
      name: e.name ?? entryIdentity(e),
      source: e.source === 'local' ? 'local' : entrySpace(e) ? 'space' : 'git',
      direct: (e.depth ?? 1) === 1,
      targets: [
        ...new Set([...(e.native_plugin ? (e.native_declared ?? []) : []), ...(e['x-ahub']?.targets ?? [])]),
      ],
      files: e.deployed_files ?? [],
      mergedFiles: (e['x-ahub']?.merged ?? []).map((m) => m.path),
    };
    if (e.version) p.version = e.version;
    if (e.resolved_ref) p.ref = e.resolved_ref;
    if (e.resolved_commit) p.commit = e.resolved_commit;
    if (e.resolved_tag) p.resolvedTag = e.resolved_tag;
    return p;
  });
}

/** `diagnostics` receives what could not be compared with a private space, without failing the others. */
export async function listOutdated(
  ctx: ProjectContext,
  diagnostics: Diagnostic[] = [],
): Promise<OutdatedInfo[]> {
  const manifestFile = await loadManifest(ctx);
  if (!manifestFile)
    throw new AhubError(
      'NOT_FOUND',
      t('no {0} in {1}. Run "ahub init" or "ahub add <package>".', [
        MANIFEST_FILE,
        path.dirname(ctx.manifestPath),
      ]),
    );
  const lock = await loadLock(ctx);
  const byId = new Map<string, LockEntry>();
  for (const e of lock?.dependencies ?? []) byId.set(entryIdentity(e), e);
  const out: OutdatedInfo[] = [];
  for (const ref of manifestFile.manifest.apm) {
    const lock = byId.get(depIdentity(ref));
    try {
      const info = await checkOutdated(ref, lock, ctx.git, ctx.spaces);
      const refused = refusedBy(ref, ctx.limits);
      if (info) out.push(refused ? { ...info, wanted: info.current, outdated: false, refused } : info);
    } catch (e) {
      if (ref.kind !== 'space' || !(e instanceof AhubError)) throw e;
      diagnostics.push({ code: 'SPACE_EXTENSION_NOT_READ', message: e.message });
    }
  }
  return out;
}

export interface InspectedFile {
  path: string;
  size: number;
  /** Text content, absent for binary or too large files. */
  text?: string;
}

export interface PackageInspection {
  dep: string;
  identity: string;
  commit?: string;
  resolvedTag?: string;
  treeSha256?: string;
  summary: PackageSummary;
  dependencies: string[];
  files: InspectedFile[];
  findings: Finding[];
  blocked: boolean;
  diagnostics: Diagnostic[];
}

/**
 * Resolves and reads a package without installing anything: content visible before installation.
 * `wholeTree: false` leaves out the hash of the rest of its repository, which takes reading all of it.
 */
export async function inspectPackage(
  ctx: ProjectContext,
  dep: string,
  opts: { includeText?: boolean; wholeTree?: boolean } = {},
): Promise<PackageInspection> {
  const ref = parseDepString(dep);
  await settleRepository(ref, ctx.git);
  const manifest = ManifestFile.create({ name: 'inspect' });
  manifest.setApmDependency(ref);
  const workDir = await mkdtemp(path.join(os.tmpdir(), 'ahub-inspect-'));
  try {
    const { packages } = await resolveAll(manifest.manifest, {
      git: ctx.git,
      projectRoot: ctx.root,
      home: ctx.home,
      workDir,
      transitive: false,
      lookOnly: true,
      ...(opts.wholeTree === false ? { wholeTree: false } : {}),
      ...(ctx.spaces ? { spaces: ctx.spaces } : {}),
    });
    const pkg = packages.find((p) => p.identity === depIdentity(ref)) ?? packages[0]!;
    const list = onlyAList(pkg.ref, pkg.content);
    if (list) throw new AhubError('PACKAGE_INVALID', list);
    const inputs = pkg.content.sourceFiles.map((f) => ({ path: f.relPath, bytes: f.bytes }));
    const findings = await scanFilesInTurns(inputs);
    const out: PackageInspection = {
      dep: canonicalDepString(ref),
      identity: pkg.identity,
      summary: { ...summarizePackage(pkg.content), deployableTargets: deployableTargets(pkg.content) },
      dependencies: (pkg.content.manifest?.apm ?? []).map((d) => canonicalDepString(d)),
      files: pkg.content.sourceFiles.map((f) => {
        const file: InspectedFile = { path: f.relPath, size: f.bytes.length };
        if (opts.includeText && f.bytes.length <= 256 * 1024 && !f.bytes.includes(0))
          file.text = f.bytes.toString('utf8');
        return file;
      }),
      findings,
      blocked: hasBlocking(findings),
      diagnostics: pkg.content.diagnostics,
    };
    if (pkg.commit) out.commit = pkg.commit;
    if (pkg.resolvedTag) out.resolvedTag = pkg.resolvedTag;
    if (pkg.treeSha256) out.treeSha256 = pkg.treeSha256;
    return out;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/** A file of a package as an Agenteca server gives it: `content` is null for a binary or large file. */
export interface ServedFile {
  path: string;
  size: number;
  content: string | null;
}

/**
 * Reads a package from the files of an indexed version, as an Agenteca server serves them (the folder
 * of the package, already rebuilt for a single-file package): the same analysis and the same local
 * security scan as `inspectPackage`, with no git. Used to show a package of a catalog quickly;
 * installing still resolves it with git.
 */
export async function inspectServedPackage(
  dep: string,
  files: ServedFile[],
  meta: { commit?: string; treeSha256?: string } = {},
  opts: { includeText?: boolean } = {},
): Promise<PackageInspection> {
  const ref = parseDepString(dep);
  if (ref.kind !== 'git') throw new AhubError('USAGE', t('not a git package: {0}', [dep]));
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ahub-served-'));
  try {
    const listed: InspectedFile[] = [];
    for (const f of files) {
      const rel = safeRelativePath(f.path);
      if (!rel)
        throw new AhubError('PACKAGE_INVALID', t('invalid file path from the catalog: {0}', [f.path]));
      const entry: InspectedFile = { path: rel, size: f.size };
      if (f.content !== null) {
        const target = path.join(dir, ...rel.split('/'));
        await mkdir(path.dirname(target), { recursive: true });
        await writeFile(target, f.content);
        const bytes = Buffer.byteLength(f.content);
        if (opts.includeText && bytes <= 256 * 1024 && !f.content.includes('\0')) entry.text = f.content;
      }
      listed.push(entry);
    }
    const single =
      ref.virtualPath && isVirtualFile(ref.virtualPath) ? path.posix.basename(ref.virtualPath) : '';
    const shortName = single
      ? single.replace(/\.(agent|prompt|instructions)\.md$/, '')
      : ref.virtualPath
        ? ref.virtualPath.split('/').pop()!
        : ref.repo!;
    const content = await readPackage(dir, shortName);
    // A single file with no manifest: its front matter describes the package (as with git).
    if (single && !content.description) {
      const file = files.find((f) => f.path.endsWith(`/${single}`) && f.content !== null);
      const description = file ? splitFrontmatter(file.content!, single).frontmatter?.description : undefined;
      if (typeof description === 'string' && description.trim())
        content.description = description.trim().slice(0, 1024);
    }
    const findings = await scanFilesInTurns(
      content.sourceFiles.map((f) => ({ path: f.relPath, bytes: f.bytes })),
    );
    const out: PackageInspection = {
      dep: canonicalDepString(ref),
      identity: depIdentity(ref),
      summary: { ...summarizePackage(content), deployableTargets: deployableTargets(content) },
      dependencies: (content.manifest?.apm ?? []).map((d) => canonicalDepString(d)),
      files: listed.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)),
      findings,
      blocked: hasBlocking(findings),
      diagnostics: content.diagnostics,
    };
    if (meta.commit && /^[0-9a-f]{40}$/.test(meta.commit)) out.commit = meta.commit;
    if (meta.treeSha256) out.treeSha256 = meta.treeSha256;
    return out;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
