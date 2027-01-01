import { cloneUrl, type DepRef, parseDepString } from './depref.js';
import type { Diagnostic } from './errors.js';
import { t } from './i18n.js';
import { withoutEnd } from './text.js';

/** Normalised catalog entry, independent of the marketplace format. */
export interface CatalogEntry {
  name: string;
  /**
   * What the package does in a few words ("Create and edit Word documents"), in the language of ahub
   * when the catalog has it, else in English (Agenteca servers). `name` stays the one to install.
   */
  title?: string;
  description?: string;
  /**
   * Language of `description` when the catalog translated it into the language of ahub (Agenteca
   * servers): `fr`, `es`… Absent for the description as published.
   */
  descriptionLanguage?: string;
  version?: string;
  /** Reference installable with `ahub add` (OpenAPM form). */
  source: string;
  license?: string;
  author?: string;
  homepage?: string;
  category?: string;
  tags?: string[];
  /** Compatible tools (claude, codex, copilot, cursor). */
  tools?: string[];
  /** The repository also has the layout of a native plugin (installable by the tools themselves). */
  nativePlugin?: boolean;
  /** Page of the package on the web site of its catalog (Agenteca servers). */
  webUrl?: string;
  /** Stars of its GitHub repository, when the catalog gives them (Agenteca servers). */
  stars?: number;
  /** Ratings left on the catalog, when there are some (Agenteca servers). */
  rating?: { average: number; count: number };
  /** Installs reported to the catalog by ahub, when there are some (Agenteca servers). */
  installs?: number;
  /**
   * Address of the package in the API of its Agenteca server (`…/api/v1/packages/<id>`): there,
   * its files can be read without cloning the repository.
   */
  apiUrl?: string;
  /** Something to ask once it is installed, in the language of ahub when known (Agenteca servers). */
  example?: string;
  /** Its place in the pack that was asked for, when the catalog says it. */
  choice?: PackChoice;
}

/** What a package is for in a pack, and whether the pack takes it unless told otherwise. */
export interface PackChoice {
  /** `task`: something to have done; `app`: the software to connect to. */
  kind: 'task' | 'app';
  /** The task in a few words, or what the software is for, in the language of ahub when known. */
  label?: string;
  /** Name of the software, for an `app`. */
  brand?: string;
  /** Taken with the pack; the others are offered. */
  selected: boolean;
  /** `false`: installed without the online services the package would connect by itself. */
  connections: boolean;
}

export interface Catalog {
  name: string;
  description?: string;
  owner?: { name: string; url?: string; email?: string };
  entries: CatalogEntry[];
}

export type MarketplaceFormat = 'claude' | 'codex' | 'copilot' | 'cursor';

/** Location of the marketplace file for each tool. */
export const MARKETPLACE_PATHS: Record<MarketplaceFormat, string> = {
  claude: '.claude-plugin/marketplace.json',
  codex: '.agents/plugins/marketplace.json',
  copilot: '.github/plugin/marketplace.json',
  cursor: '.cursor-plugin/marketplace.json',
};

/** Search order of a marketplace in a repository (APM's, extended to the Codex and Cursor formats). */
export const MARKETPLACE_SEARCH_ORDER = [
  'marketplace.json',
  '.github/plugin/marketplace.json',
  '.claude-plugin/marketplace.json',
  '.agents/plugins/marketplace.json',
  '.cursor-plugin/marketplace.json',
];

export interface MarketplaceContext {
  /** Reference of the repository that publishes the marketplace (`owner/repo`), for relative sources. */
  baseRepo?: string;
  baseRef?: string;
  /** Local folder of the marketplace, for the relative sources of a path registry. */
  baseDir?: string;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function withRef(base: string, ref: string | undefined): string {
  return ref ? `${base}#${ref}` : base;
}

/** The address of a repository, as a folder can follow it: `.git` ends its name where nothing else does. */
function repositoryAddress(url: string, followed: boolean): string {
  const bare = withoutEnd(url, '/').replace(/\.git$/, '');
  const [, host = '', place = ''] = /^(?:\w+:\/\/)?(?:[^/@]+@)?([^/:]+)(?::\d+)?[/:](.+)$/.exec(bare) ?? [];
  const known =
    /^(github\.com|bitbucket\.org|.+\.azure\.com|.+\.visualstudio\.com)$/i.test(host) ||
    `/${place}`.includes('/_git/') ||
    !/^(\w+:\/\/|git@)/.test(bare);
  return known || (!followed && place.split('/').length <= 2) ? bare : `${bare}.git`;
}

/** Converts the "source" of a marketplace entry into an OpenAPM reference. */
export function sourceToDep(
  source: unknown,
  pluginRoot: string | undefined,
  ctx: MarketplaceContext,
): string | undefined {
  const relative = (p: string): string | undefined => {
    let rel = withoutEnd(p.replace(/^\.\//, ''), '/');
    if (pluginRoot && !p.startsWith('./') && !p.startsWith('/'))
      rel = `${withoutEnd(pluginRoot.replace(/^\.\//, ''), '/')}/${rel}`;
    if (rel.split('/').includes('..')) return undefined;
    if (ctx.baseDir) return rel ? `${withoutEnd(ctx.baseDir, '/')}/${rel}` : ctx.baseDir;
    if (ctx.baseRepo) return withRef(rel ? `${ctx.baseRepo}/${rel}` : ctx.baseRepo, ctx.baseRef);
    return undefined;
  };
  if (typeof source === 'string') return relative(source);
  if (source === null || typeof source !== 'object') return undefined;
  const s = source as Record<string, unknown>;
  const ref = str(s.sha) ?? str(s.ref);
  const given = str(s.path);
  const sub = given === undefined ? undefined : withoutEnd(given.replace(/^\.?\/+/, ''), '/');
  switch (s.source) {
    case 'github': {
      const repo = str(s.repo);
      return repo ? withRef(sub ? `${repo}/${sub}` : repo, ref) : undefined;
    }
    case 'url':
    case 'git':
    case 'git-subdir': {
      const url = str(s.url) && repositoryAddress(str(s.url)!, Boolean(sub));
      return url ? withRef(sub ? `${url}/${sub}` : url, ref) : undefined;
    }
    case 'local':
      return sub !== undefined || str(s.path) ? relative(str(s.path)!) : undefined;
    default:
      return str(s.path) ? relative(str(s.path)!) : undefined;
  }
}

/**
 * Reads a marketplace.json in the Claude Code, Copilot CLI, Codex or Cursor format.
 * Entries whose source cannot be expressed (npm, archive, command) are
 * dropped with a diagnostic.
 */
export function parseMarketplace(
  json: unknown,
  ctx: MarketplaceContext = {},
): { catalog: Catalog; diagnostics: Diagnostic[] } {
  const diagnostics: Diagnostic[] = [];
  const root = (json ?? {}) as Record<string, unknown>;
  const iface = (root.interface ?? {}) as Record<string, unknown>;
  const metadata = (root.metadata ?? {}) as Record<string, unknown>;
  const catalog: Catalog = { name: str(root.name) ?? str(iface.displayName) ?? 'marketplace', entries: [] };
  const description = str(root.description) ?? str(metadata.description);
  if (description) catalog.description = description;
  if (root.owner && typeof root.owner === 'object') {
    const o = root.owner as Record<string, unknown>;
    if (str(o.name)) {
      catalog.owner = { name: str(o.name)! };
      if (str(o.url)) catalog.owner.url = str(o.url)!;
      if (str(o.email)) catalog.owner.email = str(o.email)!;
    }
  }
  const plugins = Array.isArray(root.plugins) ? root.plugins : [];
  for (const raw of plugins) {
    if (raw === null || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const name = str(p.name);
    if (!name) continue;
    const source = sourceToDep(p.source, str(metadata.pluginRoot), ctx);
    if (!source) {
      diagnostics.push({
        code: 'MARKETPLACE_SOURCE_UNSUPPORTED',
        message: t('"{0}": unsupported source type, entry skipped', [name]),
      });
      continue;
    }
    const entry: CatalogEntry = { name, source, nativePlugin: true };
    if (str(p.description)) entry.description = str(p.description)!;
    if (str(p.version)) entry.version = str(p.version)!;
    if (str(p.license)) entry.license = str(p.license)!;
    if (str(p.homepage)) entry.homepage = str(p.homepage)!;
    if (str(p.category)) entry.category = str(p.category)!;
    const author =
      p.author && typeof p.author === 'object'
        ? str((p.author as Record<string, unknown>).name)
        : str(p.author);
    if (author) entry.author = author;
    const tags = Array.isArray(p.tags) ? p.tags : Array.isArray(p.keywords) ? p.keywords : undefined;
    if (tags) entry.tags = tags.map(String);
    catalog.entries.push(entry);
  }
  return { catalog, diagnostics };
}

function claudeSource(ref: DepRef): unknown {
  if (ref.kind === 'local') return ref.localPath!.startsWith('./') ? ref.localPath : `./${ref.localPath}`;
  const pin = ref.ref ? (/^[0-9a-f]{40}$/.test(ref.ref) ? { sha: ref.ref } : { ref: ref.ref }) : {};
  const url = cloneUrl(ref);
  if (ref.virtualPath) return { source: 'git-subdir', url, path: ref.virtualPath, ...pin };
  if (ref.host === 'github.com') return { source: 'github', repo: `${ref.owner}/${ref.repo}`, ...pin };
  return { source: 'url', url, ...pin };
}

export interface ExportResult {
  path: string;
  json: Record<string, unknown>;
  diagnostics: Diagnostic[];
}

/**
 * Exports a catalog in the native marketplace format of a tool. By default,
 * only the entries whose repository is also a native plugin are exported:
 * the tools can only install that layout.
 */
export function exportMarketplace(
  catalog: Catalog,
  format: MarketplaceFormat,
  opts: { includeAll?: boolean } = {},
): ExportResult {
  const diagnostics: Diagnostic[] = [];
  const plugins: unknown[] = [];
  for (const e of catalog.entries) {
    if (!opts.includeAll && e.nativePlugin !== true) {
      diagnostics.push({
        code: 'EXPORT_NOT_NATIVE_PLUGIN',
        message: t(
          '"{0}" does not have a native plugin layout: not exported (installable with ahub or apm)',
          [e.name],
        ),
      });
      continue;
    }
    // A native plugin is only worth something for its own tool: it does not appear in the marketplace of the others.
    if (e.nativePlugin === true && e.tools && e.tools.length > 0 && !e.tools.includes(format)) continue;
    let ref: DepRef | undefined;
    try {
      ref = parseDepString(e.source);
    } catch {
      // Reported below.
    }
    // The tools read a repository or a folder, not a private space.
    if (!ref || (ref.kind !== 'git' && ref.kind !== 'local')) {
      diagnostics.push({
        code: 'EXPORT_SOURCE_INVALID',
        message: t('"{0}": source "{1}" cannot be exported', [e.name, e.source]),
      });
      continue;
    }
    const common: Record<string, unknown> = { name: e.name };
    if (e.description) common.description = e.description;
    if (e.version) common.version = e.version;

    if (format === 'codex') {
      // Codex schema: no `owner`, one `policy` per entry. Fields of the `url` source not confirmed by the documentation.
      const src =
        ref.kind === 'local'
          ? { source: 'local', path: ref.localPath }
          : ref.virtualPath
            ? {
                source: 'git-subdir',
                url: cloneUrl(ref),
                path: ref.virtualPath,
                ...(ref.ref ? { ref: ref.ref } : {}),
              }
            : { source: 'url', url: cloneUrl(ref), ...(ref.ref ? { ref: ref.ref } : {}) };
      plugins.push({
        ...common,
        source: src,
        policy: { installation: 'AVAILABLE' },
        ...(e.category ? { category: e.category } : {}),
      });
    } else if (format === 'cursor') {
      if (ref.kind !== 'local') {
        diagnostics.push({
          code: 'EXPORT_CURSOR_LOCAL_ONLY',
          message: t('"{0}": Cursor only documents local sources, entry not exported', [e.name]),
        });
        continue;
      }
      plugins.push({ ...common, source: ref.localPath });
    } else {
      const src =
        format === 'copilot' && ref.kind === 'git' && ref.virtualPath && ref.host === 'github.com'
          ? {
              source: 'github',
              repo: `${ref.owner}/${ref.repo}`,
              path: ref.virtualPath,
              ...(ref.ref ? { ref: ref.ref } : {}),
            }
          : claudeSource(ref);
      const entry: Record<string, unknown> = { ...common, source: src };
      if (e.author) entry.author = { name: e.author };
      if (e.license) entry.license = e.license;
      if (e.homepage) entry.homepage = e.homepage;
      if (e.category) entry.category = e.category;
      if (e.tags && e.tags.length > 0) entry.keywords = e.tags;
      plugins.push(entry);
    }
  }
  const json: Record<string, unknown> =
    format === 'codex'
      ? { name: catalog.name, interface: { displayName: catalog.description ?? catalog.name }, plugins }
      : {
          name: catalog.name,
          owner: catalog.owner ?? { name: catalog.name },
          ...(catalog.description ? { metadata: { description: catalog.description } } : {}),
          plugins,
        };
  return { path: MARKETPLACE_PATHS[format], json, diagnostics };
}

/** Reads the `marketplace:` block of an `apm.yml` (spec §4.7) as a catalog. */
export function catalogFromManifestBlock(block: unknown, fallbackName: string): Catalog {
  const b = (block ?? {}) as Record<string, unknown>;
  const catalog: Catalog = { name: str(b.name) ?? fallbackName, entries: [] };
  if (str(b.description)) catalog.description = str(b.description)!;
  if (b.owner && typeof b.owner === 'object') {
    const o = b.owner as Record<string, unknown>;
    if (str(o.name)) {
      catalog.owner = { name: str(o.name)! };
      if (str(o.url)) catalog.owner.url = str(o.url)!;
    }
  }
  for (const raw of Array.isArray(b.packages) ? b.packages : []) {
    if (raw === null || typeof raw !== 'object') continue;
    const p = raw as Record<string, unknown>;
    const name = str(p.name);
    const source = str(p.source);
    if (!name || !source) continue;
    const version = str(p.version);
    const entry: CatalogEntry = {
      name,
      source:
        version && !source.includes('#') && !/^(\.{1,2}\/|\/|~\/)/.test(source)
          ? `${source}#${version}`
          : source,
    };
    if (str(p.description)) entry.description = str(p.description)!;
    if (version) entry.version = version;
    if (str(p.license)) entry.license = str(p.license)!;
    if (str(p.category)) entry.category = str(p.category)!;
    if (Array.isArray(p.tags)) entry.tags = p.tags.map(String);
    if (Array.isArray(p.tools)) entry.tools = p.tools.map(String);
    if (p.nativePlugin === true || p['x-ahub-native-plugin'] === true) entry.nativePlugin = true;
    catalog.entries.push(entry);
  }
  return catalog;
}
