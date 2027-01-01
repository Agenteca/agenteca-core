import { AhubError } from './errors.js';
import { t } from './i18n.js';
import { withoutEnd } from './text.js';

export const IMPLEMENTATION_DEFAULT_HOST = 'github.com';

export type UrlForm = 'shorthand' | 'https' | 'http' | 'ssh' | 'scp';

/** Parsed OpenAPM dependency reference (spec §4.3). */
export interface DepRef {
  /** `space`: an extension of a private space, which its Agenteca server gives to those who see it. */
  kind: 'git' | 'local' | 'registry' | 'space';
  /** Original URL form, kept to build the clone URL. */
  form?: UrlForm;
  host?: string;
  port?: number;
  /** Everything between the host and the repository: `acme`, `acme/team/ai` for a GitLab subgroup. */
  owner?: string;
  repo?: string;
  /**
   * The address does not say where the repository ends and where the folder begins
   * (`gitlab.com/acme/team/skills/pdf`): `owner`, `repo` and `virtualPath` are a first guess, which
   * `settleRepository` checks with the git host. `repoUrl/virtualPath` is right in any case.
   */
  unsure?: true;
  /** Canonical identity of the repository: `host/owner/repo`. */
  repoUrl?: string;
  virtualPath?: string;
  ref?: string;
  localPath?: string;
  alias?: string;
  skills?: string[];
  targets?: string[];
  /**
   * `false`: installed without the online services it would connect (`x-ahub: { connections: false }`).
   * The rest of the package, the programs it runs on the computer included, is installed.
   */
  connections?: false;
  /** `id:` entry (REST registry): kept, not resolved in v0.1. */
  registryId?: string;
  /** Private space: address of its server, without a final slash. */
  server?: string;
  /** Private space: its short name, as in the address of its pages. */
  space?: string;
  /** Private space: number of the extension in it. */
  extension?: number;
  /** Private space: name of the extension, to write next to its number for those who read the manifest. */
  label?: string;
}

const HOST_RE = /^[A-Za-z0-9.-]+$/;
const OWNER_RE = /^[A-Za-z0-9_-]+$/;
/** Outside GitHub: a group may have a dot, and the personal space of a Bitbucket user starts with `~`. */
const GROUP_RE = /^~?[A-Za-z0-9_.-]+$/;
/** Azure DevOps lets projects and repositories have spaces and accents. */
const AZURE_RE = /^[\p{L}\p{M}\p{N}_][\p{L}\p{M}\p{N}_ .()&'+-]*$/u;
/** Hosts where a repository is always `owner/repo`: what follows is a folder. */
const TWO_LEVEL_HOSTS = new Set(['github.com', 'bitbucket.org', 'codeberg.org']);
/** Azure DevOps in the cloud: `organisation/project/repository`, with `_git` in the web addresses. */
const isAzure = (host: string): boolean => host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
const REPO_RE = /^[A-Za-z0-9_.-]+$/;
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const LOCAL_PREFIXES = ['./', '../', '/', '~/', '.\\', '..\\', '~\\'];
const LOCAL_TAIL_RE = /^[A-Za-z0-9/\\:._~-]+$/;
const ALIAS_RE = /^[A-Za-z0-9._-]+$/;

export function isLocalPathString(s: string): boolean {
  return LOCAL_PREFIXES.some((p) => s.startsWith(p));
}

const SPACE_PREFIX = 'space:';
/** Short name of a private space, as in the address of its pages. */
export const SPACE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const NUMBER_RE = /^[1-9]\d{0,14}$/;

/** Address of an Agenteca server in its only written form; `undefined` when it is not one. */
export function serverAddress(url: string): string | undefined {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if ((u.protocol !== 'https:' && u.protocol !== 'http:') || u.username || u.password || u.search || u.hash)
    return undefined;
  // `https://ftp://host` is an address for the URL parser, whose host would be `ftp`.
  if (u.pathname.includes('//')) return undefined;
  return `${u.origin}${withoutEnd(u.pathname, '/')}`;
}

/** An extension of a private space, by its number; `undefined` when one of the three is not right. */
export function spaceRef(server: string, space: string, extension: string | number): DepRef | undefined {
  const at = serverAddress(server);
  if (!at || !SPACE_RE.test(space) || !NUMBER_RE.test(String(extension))) return undefined;
  return { kind: 'space', server: at, space, extension: Number(extension) };
}

/** `space:<server>/<space>/<number>`: the server is left out when the person does not write it. */
function splitSpace(entry: string): { server?: string; space: string; extension: string } | undefined {
  if (!entry.startsWith(SPACE_PREFIX)) return undefined;
  const parts = entry.slice(SPACE_PREFIX.length).split('/');
  const extension = parts.pop() ?? '';
  const space = parts.pop() ?? '';
  const place = parts.join('/');
  return {
    ...(place ? { server: /^https?:\/\//.test(place) ? place : `https://${place}` } : {}),
    space,
    extension,
  };
}

const spaceString = (ref: DepRef): string =>
  `${SPACE_PREFIX}${ref.server!.replace(/^https:\/\//, '')}/${ref.space}/${ref.extension}`;

function bad(entry: string, why: string): never {
  // A password pasted with the address must not end up in a log.
  const shown = entry.replace(/(\/\/[^/:@\s]*:)[^/@\s]+@/g, '$1***@');
  throw new AhubError('MANIFEST_INVALID', t('invalid dependency "{0}": {1}', [shown, why]), { entry: shown });
}

function stripGitSuffix(repo: string): string {
  return repo.endsWith('.git') ? repo.slice(0, -4) : repo;
}

interface Split {
  owner: string[];
  repo: string;
  folder: string[];
  unsure?: boolean;
}

/** Splits the path of an Azure DevOps address; `undefined` when it does not lead to a repository. */
function splitAzure(host: string, segments: string[]): Split | undefined {
  let parts = segments;
  const legacy = host === 'dev.azure.com' ? undefined : host.slice(0, -'.visualstudio.com'.length);
  if (legacy) {
    // The organisation is in the name of the host, and in our own written form.
    if (parts[0] === 'DefaultCollection' || (parts[0]?.toLowerCase() === legacy && parts[1] !== '_git'))
      parts = parts.slice(1);
    parts = [legacy, ...parts];
  }
  const [org, ...rest]: Array<string | undefined> = parts;
  const at = rest.indexOf('_git');
  // `…/_git/skills`: the repository of a project that has its name.
  const named = at === 0 ? [rest[1], ...rest.slice(1)] : at === 1 ? [rest[0], ...rest.slice(2)] : rest;
  const [project, repo] = named;
  const folder = named.slice(2) as string[];
  return at > 1 || !org || !project || !repo ? undefined : { owner: [org, project], repo, folder };
}

/** Where the repository ends in the path of an address, according to what each git host allows. */
function splitRepository(host: string, segments: string[], whole: boolean): Split {
  const cut = (n: number, skip = 0): Split => ({
    owner: segments.slice(0, n - 1),
    repo: segments[n - 1]!,
    folder: segments.slice(n + skip),
  });
  if (TWO_LEVEL_HOSTS.has(host)) return cut(2);
  // `.git` ends the name of the repository, whatever the host.
  const marked = segments.findIndex((s, i) => i > 0 && s.endsWith('.git') && s !== '.git');
  if (marked > 0) return cut(marked + 1);
  // Azure DevOps installed by a company: its addresses have `_git` before the repository.
  const azure = segments.indexOf('_git');
  if (azure > 0 && segments.length > azure + 1) return cut(azure + 2);
  if (whole || segments.length === 2) return cut(segments.length);
  // Bitbucket installed by a company: `/scm/PROJECT/repository`.
  return { ...cut(segments[0] === 'scm' ? 3 : 2), unsure: segments[0] !== 'scm' || segments.length > 3 };
}

function finishGit(
  entry: string,
  form: UrlForm,
  host: string,
  port: number | undefined,
  segments: string[],
  ref: string | undefined,
  whole = false,
): DepRef {
  if (!HOST_RE.test(host)) bad(entry, t('invalid host "{0}"', [host]));
  if (segments.length < 2) bad(entry, t('at least owner/repo is required'));
  let h = host.toLowerCase();
  // Over SSH, Azure DevOps has its own host and starts the path with `v3`.
  if ((h === 'ssh.dev.azure.com' || h === 'vs-ssh.visualstudio.com') && segments[0] === 'v3') {
    h = 'dev.azure.com';
    segments = segments.slice(1);
  }
  const azure = isAzure(h) || segments.includes('_git');
  if (azure) segments = segments.map((s) => decodeSegment(entry, s));
  const split = isAzure(h) ? splitAzure(h, segments) : splitRepository(h, segments, whole);
  if (!split)
    bad(entry, t('an Azure DevOps address has the form dev.azure.com/organisation/project/_git/repository'));
  const ownerRe = azure ? AZURE_RE : h === IMPLEMENTATION_DEFAULT_HOST ? OWNER_RE : GROUP_RE;
  for (const seg of split.owner)
    if (!ownerRe.test(seg) || seg === '.' || seg === '..') bad(entry, t('invalid owner "{0}"', [seg]));
  const owner = split.owner.join('/');
  const repo = stripGitSuffix(split.repo);
  if (!repo || !(azure ? AZURE_RE : REPO_RE).test(repo) || repo === '.' || repo === '..')
    bad(entry, t('invalid repository "{0}"', [split.repo]));
  for (const seg of split.folder) {
    if (!SEGMENT_RE.test(seg) || seg === '.' || seg === '..')
      bad(entry, t('invalid path segment "{0}"', [seg]));
  }
  if (ref !== undefined && (ref.length === 0 || /[^\x21-\x7e]/.test(ref)))
    bad(entry, t('invalid reference (#ref)'));
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535))
    bad(entry, t('port outside 1-65535'));
  const out: DepRef = { kind: 'git', form, host: h, owner, repo, repoUrl: `${h}/${owner}/${repo}` };
  if (port !== undefined) out.port = port;
  if (split.folder.length > 0) out.virtualPath = split.folder.join('/');
  if (split.unsure) out.unsure = true;
  if (ref !== undefined) out.ref = ref;
  return out;
}

function decodeSegment(entry: string, segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return bad(entry, t('invalid path segment "{0}"', [segment]));
  }
}

/** The same reference with its repository ending after `levels` segments of the path. */
export function withRepositoryAt(ref: DepRef, levels: number): DepRef {
  const all = pathSegments(ref);
  const owner = all.slice(0, levels - 1).join('/');
  const repo = all[levels - 1]!;
  const { unsure: _unsure, virtualPath: _folder, ...rest } = ref;
  const folder = all.slice(levels).join('/');
  return {
    ...rest,
    owner,
    repo,
    repoUrl: `${ref.host}/${owner}/${repo}`,
    ...(folder ? { virtualPath: folder } : {}),
  };
}

/** Every segment after the host, the repository and the folder together. */
export function pathSegments(ref: DepRef): string[] {
  return [ref.owner!, ref.repo!, ...(ref.virtualPath ? [ref.virtualPath] : [])].flatMap((p) => p.split('/'));
}

/** Parses the string form of a dependency (ABNF of spec §4.3.1, req-mf-007). */
export function parseDepString(input: string, defaultHost = IMPLEMENTATION_DEFAULT_HOST): DepRef {
  return parseAddress(input, defaultHost, false);
}

/** `whole`: the address is that of a repository, without a folder after it. */
function parseAddress(input: string, defaultHost: string, whole: boolean): DepRef {
  const entry = input.trim();
  if (!entry) bad(input, t('empty string'));

  if (isLocalPathString(entry)) {
    if (!LOCAL_TAIL_RE.test(entry)) bad(entry, t('characters not allowed in a local path'));
    return { kind: 'local', localPath: entry.replace(/\\/g, '/') };
  }

  const inSpace = splitSpace(entry);
  if (inSpace) {
    const found = inSpace.server && spaceRef(inSpace.server, inSpace.space, inSpace.extension);
    return (
      found || bad(entry, t('an extension of a private space has the form space:<server>/<space>/<number>'))
    );
  }

  const hashAt = entry.indexOf('#');
  const main = hashAt === -1 ? entry : entry.slice(0, hashAt);
  const ref = hashAt === -1 ? undefined : entry.slice(hashAt + 1);

  if (/^https?:\/\/([^/@]*)@/.exec(main)?.[1]?.includes(':'))
    bad(entry, t('leave the password out of the address: git uses the one saved on this computer'));
  // The "Clone" button of Bitbucket and Azure DevOps puts the account name before the host.
  const urlMatch =
    /^(https:\/\/(?:[^/:@]+@)?|http:\/\/(?:[^/:@]+@)?|ssh:\/\/git@)([^/:@]+)(?::(\d+))?\/(.+)$/.exec(main);
  if (urlMatch) {
    const scheme = urlMatch[1]!;
    const form: UrlForm = scheme.startsWith('https://')
      ? 'https'
      : scheme.startsWith('http://')
        ? 'http'
        : 'ssh';
    const port = urlMatch[3] ? Number(urlMatch[3]) : undefined;
    const segments = withoutEnd(urlMatch[4]!, '/').split('/');
    return finishGit(entry, form, urlMatch[2]!, port, segments, ref, whole);
  }
  const scpMatch = /^git@([^/:]+)[:/](.+)$/.exec(main);
  if (scpMatch) {
    return finishGit(entry, 'scp', scpMatch[1]!, undefined, scpMatch[2]!.split('/'), ref, whole);
  }
  if (main.includes('://') || main.includes('@')) bad(entry, t('unrecognised URL form'));

  const segments = main.split('/');
  if (segments.some((s) => s.length === 0)) bad(entry, t('empty segment'));
  // Shorthand with a host: the first segment is a domain name (contains a dot).
  if (segments.length >= 3 && segments[0]!.includes('.') && HOST_RE.test(segments[0]!)) {
    return finishGit(entry, 'shorthand', segments[0]!, undefined, segments.slice(1), ref, whole);
  }
  return finishGit(entry, 'shorthand', defaultHost, undefined, segments, ref, whole);
}

function asStringList(value: unknown, entryLabel: string, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  if (!list.every((v) => typeof v === 'string' && v.length > 0)) {
    bad(entryLabel, t('"{0}" must be a string or a list of strings', [field]));
  }
  return list as string[];
}

/** Parses a `dependencies.apm[]` entry, string form or object form (spec §4.3.2). */
export function parseDepEntry(entry: unknown, defaultHost = IMPLEMENTATION_DEFAULT_HOST): DepRef {
  if (typeof entry === 'string') return parseDepString(entry, defaultHost);
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    bad(JSON.stringify(entry), t('a string or an object is expected'));
  }
  const o = entry as Record<string, unknown>;
  const label = JSON.stringify(o);
  if (o.git !== undefined && o.id !== undefined)
    bad(label, t('"git" and "id" are mutually exclusive (req-mf-011)'));

  let ref: DepRef;
  if (typeof o.id === 'string') {
    // OpenAPM names a registry by a short name: an address says that it is a server with private spaces.
    const [space = '', extension = '', ...more] = o.id.split('/');
    const inSpace =
      typeof o.registry === 'string' && more.length === 0 && spaceRef(o.registry, space, extension);
    ref = inSpace || { kind: 'registry', registryId: o.id };
  } else if (typeof o.git === 'string') {
    if (o.git === 'parent')
      bad(label, t('"git: parent" is only valid in a transitive package (not supported in v0.1)'));
    // With `path`, `git` is the address of the repository alone.
    ref = parseAddress(o.git, defaultHost, typeof o.path === 'string' && o.path !== '');
    if (ref.kind !== 'git') bad(label, t('"git" must point to a repository'));
    if (typeof o.path === 'string' && o.path) {
      const p = withoutEnd(o.path.replace(/^\/+/, ''), '/');
      for (const seg of p.split('/')) {
        if (!SEGMENT_RE.test(seg) || seg === '..' || seg === '.')
          bad(label, t('invalid path "{0}"', [o.path]));
      }
      ref.virtualPath = ref.virtualPath ? `${ref.virtualPath}/${p}` : p;
    }
    if (o.ref !== undefined) {
      if (typeof o.ref !== 'string' || !o.ref) bad(label, t('"ref" must be a non-empty string'));
      ref.ref = o.ref;
    }
  } else if (typeof o.path === 'string') {
    if (!isLocalPathString(o.path)) bad(label, t('"path" alone must be a local path (./, ../, /, ~/)'));
    ref = parseDepString(o.path, defaultHost);
  } else {
    bad(label, t('"git", "id" or "path" is missing'));
  }

  if (o.alias !== undefined) {
    const alias = typeof o.alias === 'string' ? o.alias.trim() : '';
    if (!alias || !ALIAS_RE.test(alias) || alias === '.' || alias === '..') {
      bad(label, t('invalid alias "{0}" (req-mf-025)', [String(o.alias)]));
    }
    ref.alias = alias;
  }
  const skills = asStringList(o.skills, label, 'skills');
  if (skills) ref.skills = skills;
  const targets = asStringList(o.targets, label, 'targets');
  if (targets) ref.targets = targets;
  const own = o['x-ahub'];
  if (own && typeof own === 'object' && (own as Record<string, unknown>).connections === false)
    ref.connections = false;
  return ref;
}

/** Identity key of a dependency: repository + subpath, or local path. */
export function depIdentity(ref: DepRef): string {
  if (ref.kind === 'local') return `local:${ref.localPath}`;
  if (ref.kind === 'registry') return `registry:${ref.registryId}`;
  if (ref.kind === 'space') return spaceString(ref);
  return ref.virtualPath ? `${ref.repoUrl}/${ref.virtualPath}` : ref.repoUrl!;
}

/**
 * Canonical written form (req-mf-009): only the default host is removed;
 * other hosts keep their full name.
 */
export function canonicalDepString(ref: DepRef, defaultHost = IMPLEMENTATION_DEFAULT_HOST): string {
  if (ref.kind === 'local') return ref.localPath!;
  if (ref.kind === 'registry') return ref.registryId!;
  if (ref.kind === 'space') return spaceString(ref);
  let base = repositoryString(ref, defaultHost, ref.virtualPath !== undefined);
  if (ref.virtualPath) base += `/${ref.virtualPath}`;
  if (ref.ref) base += `#${ref.ref}`;
  return base;
}

/**
 * Written form of the repository of a reference. Where only `.git` tells its end (a GitLab subgroup,
 * or a folder on a host whose repositories may be deep), it is kept. `followed`: a folder comes after.
 */
export function repositoryString(
  ref: DepRef,
  defaultHost = IMPLEMENTATION_DEFAULT_HOST,
  followed = true,
): string {
  const host = ref.host!;
  const known = TWO_LEVEL_HOSTS.has(host) || isAzure(host) || ref.owner!.split('/').includes('_git');
  const mark = !known && !ref.unsure && (followed || ref.owner!.includes('/')) ? '.git' : '';
  const place = `${ref.owner}/${ref.repo}${mark}`;
  if (ref.form !== 'http' && ref.form !== 'ssh' && ref.port === undefined)
    return host === defaultHost.toLowerCase() ? place : `${host}/${place}`;
  const scheme = ref.form === 'http' ? 'http://' : ref.form === 'ssh' ? 'ssh://git@' : 'https://';
  return `${scheme}${host}${ref.port ? `:${ref.port}` : ''}/${place}`;
}

/** Whether a tool that follows the spec to the letter needs `path:` apart to read this reference. */
export const needsPathApart = (ref: DepRef): boolean =>
  ref.virtualPath !== undefined && repositoryString(ref).endsWith('.git');

/** git clone URL matching the reference. */
export function cloneUrl(ref: DepRef): string {
  if (ref.kind !== 'git') throw new AhubError('INTERNAL', t('cloneUrl: not a git reference'));
  const host = ref.host!;
  const hostPort = `${host}${ref.port ? `:${ref.port}` : ''}`;
  const place = `${ref.owner}/${ref.repo}`;
  if (isAzure(host)) {
    const [org, project] = ref.owner!.split('/').map(encodeURIComponent);
    const repo = encodeURIComponent(ref.repo!);
    if (ref.form === 'ssh' || ref.form === 'scp') return `git@ssh.dev.azure.com:v3/${org}/${project}/${repo}`;
    return `https://${hostPort}/${host === 'dev.azure.com' ? `${org}/` : ''}${project}/_git/${repo}`;
  }
  // Azure DevOps installed by a company: the address with `_git`, as it is.
  const at = place.includes('/_git/') ? place.split('/').map(encodeURIComponent).join('/') : `${place}.git`;
  switch (ref.form) {
    case 'http':
      return `http://${hostPort}/${at}`;
    case 'ssh':
      return `ssh://git@${hostPort}/${at}`;
    case 'scp':
      return `git@${host}:${at}`;
    default:
      return `https://${hostPort}/${at}`;
  }
}

/** A virtual path designates a file only from its extension (req-mf-008). */
export function isVirtualFile(virtualPath: string): boolean {
  return /\.(prompt|instructions|agent)\.md$/.test(virtualPath);
}

export type CliPackageArg =
  | { type: 'dep'; dep: string }
  | { type: 'catalog'; name: string; registry?: string }
  | { type: 'space'; space: string; extension: number };

/**
 * Interprets the argument of `ahub add`.
 * Documented convenience deviation: `owner/repo@tag` is accepted and rewritten as
 * `owner/repo#tag`; `name` or `name@registry` (without `/`) designates a catalog package.
 * `space:<space>/<number>` is an extension of a private space, on a server still to find.
 */
export function parseCliPackageArg(arg: string): CliPackageArg {
  const a = arg.trim();
  if (!a) throw new AhubError('USAGE', t('empty package name'));
  if (isLocalPathString(a)) return { type: 'dep', dep: a };
  const inSpace = splitSpace(a);
  if (inSpace?.server) return { type: 'dep', dep: a };
  if (inSpace) {
    if (!SPACE_RE.test(inSpace.space) || !NUMBER_RE.test(inSpace.extension))
      throw new AhubError('USAGE', t('invalid catalog reference "{0}"', [a]));
    return { type: 'space', space: inSpace.space, extension: Number(inSpace.extension) };
  }
  if (!a.includes('/')) {
    const at = a.indexOf('@');
    if (at === -1) return { type: 'catalog', name: a };
    const name = a.slice(0, at);
    const registry = a.slice(at + 1);
    if (!name || !registry) throw new AhubError('USAGE', t('invalid catalog reference "{0}"', [a]));
    return { type: 'catalog', name, registry };
  }
  if (!a.includes('#')) {
    const lastSlash = a.lastIndexOf('/');
    const at = a.lastIndexOf('@');
    if (at > lastSlash) return { type: 'dep', dep: `${a.slice(0, at)}#${a.slice(at + 1)}` };
  }
  return { type: 'dep', dep: a };
}
