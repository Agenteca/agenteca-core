import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RegistryConfig } from './config.js';
import { canonicalDepString, parseDepString } from './depref.js';
import { AhubError, type Diagnostic } from './errors.js';
import { ensureMirror, type GitOptions, materialize, revParse } from './git.js';
import { MANIFEST_FILE, ManifestFile } from './manifest.js';
import {
  type Catalog,
  type CatalogEntry,
  catalogFromManifestBlock,
  MARKETPLACE_SEARCH_ORDER,
  parseMarketplace,
} from './marketplace.js';
import { repoLocation, resolveLocalPath } from './resolver.js';
import { getLocale, t } from './i18n.js';

export interface RegistryContext {
  git: GitOptions;
  home: string;
  cwd: string;
  fetch?: typeof fetch;
}

export interface RegistryEntry extends CatalogEntry {
  registry: string;
}

/** Reads the catalog of a folder: `apm.yml` with a `marketplace:` block first, otherwise a native marketplace.json. */
async function catalogFromDir(
  dir: string,
  name: string,
  ctx: { baseRepo?: string; baseRef?: string; baseDir?: string },
): Promise<{ catalog: Catalog; diagnostics: Diagnostic[] }> {
  const manifestPath = path.join(dir, MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const manifest = ManifestFile.parse(
      await readFile(manifestPath, 'utf8'),
      `${name}/${MANIFEST_FILE}`,
    ).manifest;
    if (manifest.marketplace !== undefined) {
      const catalog = catalogFromManifestBlock(manifest.marketplace, manifest.name);
      // Relative sources of the block are resolved against the repository or the folder of the registry.
      for (const e of catalog.entries) {
        if (/^\.{1,2}\//.test(e.source)) {
          const rel = e.source.replace(/^\.\//, '');
          if (ctx.baseDir) e.source = `${ctx.baseDir.replace(/\/+$/, '')}/${rel}`;
          else if (ctx.baseRepo) e.source = `${ctx.baseRepo}/${rel}${ctx.baseRef ? `#${ctx.baseRef}` : ''}`;
        }
      }
      return { catalog, diagnostics: [] };
    }
  }
  for (const rel of MARKETPLACE_SEARCH_ORDER) {
    const file = path.join(dir, rel);
    if (!existsSync(file)) continue;
    let json: unknown;
    try {
      json = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new AhubError('REGISTRY_FAILED', t('registry "{0}": {1} is not valid JSON', [name, rel]));
    }
    return parseMarketplace(json, ctx);
  }
  throw new AhubError(
    'REGISTRY_FAILED',
    t('registry "{0}": no catalog found (apm.yml with "marketplace:" or marketplace.json)', [name]),
  );
}

/**
 * Loads the full catalog of a registry. With `query`, an Agenteca server only gives the packages
 * that answer it, best first (it knows the translations, the synonyms and the examples of requests);
 * the other registries give everything.
 */
export async function loadCatalog(
  reg: RegistryConfig,
  ctx: RegistryContext,
  query = '',
): Promise<{ catalog: Catalog; diagnostics: Diagnostic[] }> {
  if (reg.kind === 'path') {
    const dir = resolveLocalPath(reg.url, ctx.cwd, ctx.home);
    if (!existsSync(dir))
      throw new AhubError(
        'REGISTRY_FAILED',
        t('registry "{0}": folder not found ({1})', [reg.name, reg.url]),
      );
    return catalogFromDir(dir, reg.name, { baseDir: dir });
  }
  if (reg.kind === 'git') {
    const ref = parseDepString(reg.url);
    if (ref.kind !== 'git')
      throw new AhubError('REGISTRY_FAILED', t('registry "{0}": invalid git URL', [reg.name]));
    const gitDir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, true);
    const commit = await revParse(gitDir, ref.ref ?? 'HEAD');
    if (!commit) throw new AhubError('REGISTRY_FAILED', t('registry "{0}": reference not found', [reg.name]));
    const work = await mkdtemp(path.join(os.tmpdir(), 'ahub-registry-'));
    try {
      await materialize(gitDir, commit, work);
      const dir = ref.virtualPath ? path.join(work, ...ref.virtualPath.split('/')) : work;
      const { ref: _ref, virtualPath: _vp, ...repoOnly } = ref;
      const baseRepo = canonicalDepString(repoOnly) + (ref.virtualPath ? `/${ref.virtualPath}` : '');
      return await catalogFromDir(dir, reg.name, { baseRepo, baseRef: ref.ref ?? commit });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  // Agenteca server: REST API described by the OpenAPI document of agenteca-server.
  const doFetch = ctx.fetch ?? fetch;
  const entries: CatalogEntry[] = [];
  const base = reg.url.replace(/\/+$/, '');
  // The descriptions in the language of ahub (AHUB_LANG, set by the extensions and the app), when
  // the catalog has translated them.
  const locale = getLocale();
  const lang = locale === 'en' ? '' : `&lang=${locale}`;
  const q = query.trim() ? `&q=${encodeURIComponent(query.trim().slice(0, 200))}` : '';
  for (let page = 1; page <= 50; page++) {
    let res: Response;
    try {
      res = await doFetch(`${base}/api/v1/packages?page=${page}&pageSize=100${lang}${q}`, {
        headers: { accept: 'application/json' },
      });
    } catch (e) {
      throw new AhubError(
        'REGISTRY_FAILED',
        t('registry "{0}" unreachable: {1}', [reg.name, e instanceof Error ? e.message : String(e)]),
      );
    }
    if (!res.ok)
      throw new AhubError('REGISTRY_FAILED', t('registry "{0}": HTTP response {1}', [reg.name, res.status]));
    const body = (await res.json()) as { items?: Array<Record<string, unknown>>; total?: number };
    for (const it of body.items ?? []) {
      if (typeof it.name !== 'string' || typeof it.source !== 'string') continue;
      const e: CatalogEntry = { name: it.name, source: it.source };
      if (typeof it.title === 'string' && it.title.trim()) e.title = it.title.trim();
      if (typeof it.description === 'string') e.description = it.description;
      if (
        typeof it.descriptionLanguage === 'string' &&
        /^[a-z]{2}(-[A-Za-z]+)?$/.test(it.descriptionLanguage)
      )
        e.descriptionLanguage = it.descriptionLanguage;
      if (typeof it.latestVersion === 'string') e.version = it.latestVersion;
      if (typeof it.license === 'string') e.license = it.license;
      if (Array.isArray(it.tools)) e.tools = it.tools.map(String);
      if (Array.isArray(it.tags)) e.tags = it.tags.map(String);
      if (it.nativePlugin === true) e.nativePlugin = true;
      if (typeof it.webUrl === 'string' && /^https?:\/\//.test(it.webUrl)) e.webUrl = it.webUrl;
      if (typeof it.stars === 'number' && Number.isInteger(it.stars) && it.stars >= 0) e.stars = it.stars;
      if (typeof it.installs === 'number' && Number.isInteger(it.installs) && it.installs > 0)
        e.installs = it.installs;
      if (typeof it.id === 'number' && Number.isInteger(it.id) && it.id > 0)
        e.apiUrl = `${base}/api/v1/packages/${it.id}`;
      const rating = it.rating as { average?: unknown; count?: unknown } | null | undefined;
      if (
        rating &&
        typeof rating.average === 'number' &&
        typeof rating.count === 'number' &&
        rating.count > 0 &&
        rating.average >= 1 &&
        rating.average <= 5
      )
        e.rating = { average: rating.average, count: rating.count };
      entries.push(e);
    }
    if (!body.items || body.items.length < 100) break;
  }
  return { catalog: { name: reg.name, entries }, diagnostics: [] };
}

export function matchesQuery(entry: CatalogEntry, query: string): boolean {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  // The source names the publisher (anthropics/skills/…): searching for it finds its packages.
  const hay = [entry.name, entry.description ?? '', ...(entry.tags ?? []), entry.category ?? '', entry.source]
    .join(' ')
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}

/**
 * How well an entry answers a query, lower is better: 0 its name is the query, 1 every term is in
 * its name, 2 every term is in its name, tags or category, 3 the description or the source is needed.
 */
export function relevance(entry: CatalogEntry, query: string): number {
  const q = query.trim().toLowerCase().replace(/\s+/g, ' ');
  const terms = q.split(' ').filter(Boolean);
  if (terms.length === 0) return 3;
  const name = entry.name.toLowerCase();
  if (name === q || name === q.replace(/ /g, '-')) return 0;
  if (terms.every((t) => name.includes(t))) return 1;
  const labels = [name, ...(entry.tags ?? []), entry.category ?? ''].join(' ').toLowerCase();
  if (terms.every((t) => labels.includes(t))) return 2;
  return 3;
}

/**
 * Most relevant entries first. Equally relevant ones go by popularity (GitHub stars, then installs),
 * then keep the order of their registries.
 */
export function rankEntries<T extends CatalogEntry>(entries: T[], query: string): T[] {
  return entries
    .map((entry, index) => ({ entry, index, score: relevance(entry, query) }))
    .sort(
      (a, b) =>
        a.score - b.score ||
        (b.entry.stars ?? 0) - (a.entry.stars ?? 0) ||
        (b.entry.installs ?? 0) - (a.entry.installs ?? 0) ||
        a.index - b.index,
    )
    .map((x) => x.entry);
}

export interface SearchResult {
  entries: RegistryEntry[];
  /** Failed registries: the search goes on with the others, the failure is reported. */
  failures: Array<{ registry: string; message: string }>;
}

/** Searches every configured registry (or a single one); the most relevant entries come first. */
export async function searchRegistries(
  registries: RegistryConfig[],
  query: string,
  ctx: RegistryContext,
  opts: { registry?: string; tool?: string } = {},
): Promise<SearchResult> {
  const selected = opts.registry ? registries.filter((r) => r.name === opts.registry) : registries;
  if (opts.registry && selected.length === 0)
    throw new AhubError('NOT_FOUND', t('unknown registry "{0}"', [opts.registry]));
  const result: SearchResult = { entries: [], failures: [] };
  const answered: RegistryEntry[] = [];
  const matching: RegistryEntry[] = [];
  for (const reg of selected) {
    try {
      const { catalog } = await loadCatalog(reg, ctx, query);
      for (const e of catalog.entries) {
        if (reg.kind !== 'server' && !matchesQuery(e, query)) continue;
        if (opts.tool && e.tools && e.tools.length > 0 && !e.tools.includes(opts.tool)) continue;
        (reg.kind === 'server' && query.trim() ? answered : matching).push({ ...e, registry: reg.name });
      }
    } catch (e) {
      result.failures.push({ registry: reg.name, message: e instanceof Error ? e.message : String(e) });
    }
  }
  // The answers of a server keep its order; a package named exactly like the query still comes first.
  const found = [...answered, ...(query.trim() ? rankEntries(matching, query) : matching)];
  const exact = (e: RegistryEntry): boolean => query.trim() !== '' && relevance(e, query) === 0;
  result.entries = [...found.filter(exact), ...found.filter((e) => !exact(e))];
  return result;
}
