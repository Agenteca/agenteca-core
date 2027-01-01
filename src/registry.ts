import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { RegistryConfig } from './config.js';
import { parseDepString, repositoryString } from './depref.js';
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
import { repoLocation, resolveLocalPath, settleRepository } from './resolver.js';
import { getLocale, t } from './i18n.js';
import { withoutEnd } from './text.js';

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
          if (ctx.baseDir) e.source = `${withoutEnd(ctx.baseDir, '/')}/${rel}`;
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
    await settleRepository(ref, ctx.git);
    const gitDir = await ensureMirror(repoLocation(ref, ctx.git), ctx.git, true);
    const commit = await revParse(gitDir, ref.ref ?? 'HEAD');
    if (!commit) throw new AhubError('REGISTRY_FAILED', t('registry "{0}": reference not found', [reg.name]));
    const work = await mkdtemp(path.join(os.tmpdir(), 'ahub-registry-'));
    try {
      await materialize(gitDir, commit, work);
      const dir = ref.virtualPath ? path.join(work, ...ref.virtualPath.split('/')) : work;
      const baseRepo = repositoryString(ref) + (ref.virtualPath ? `/${ref.virtualPath}` : '');
      return await catalogFromDir(dir, reg.name, { baseRepo, baseRef: ref.ref ?? commit });
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  const q = query.trim().slice(0, 200);
  return {
    catalog: { name: reg.name, entries: await servedEntries(reg, ctx, q ? { q } : {}) },
    diagnostics: [],
  };
}

const baseOf = (reg: RegistryConfig): string => withoutEnd(reg.url, '/');

/** One answer of the REST API of an Agenteca server, described by the OpenAPI document of agenteca-server. */
async function served(reg: RegistryConfig, ctx: RegistryContext, pathAndQuery: string): Promise<Response> {
  const doFetch = ctx.fetch ?? fetch;
  try {
    return await doFetch(`${baseOf(reg)}${pathAndQuery}`, { headers: { accept: 'application/json' } });
  } catch (e) {
    throw new AhubError(
      'REGISTRY_FAILED',
      t('registry "{0}" unreachable: {1}', [reg.name, e instanceof Error ? e.message : String(e)]),
    );
  }
}

const refused = (reg: RegistryConfig, res: Response): AhubError =>
  new AhubError(
    'REGISTRY_FAILED',
    res.status === 401
      ? t('registry "{0}": your sign-in is no longer valid. Sign in again: ahub login --registry {0}', [
          reg.name,
        ])
      : t('registry "{0}": HTTP response {1}', [reg.name, res.status]),
  );

/** Packages of an Agenteca server: all of them, those that answer a query, or those of a pack. */
async function servedEntries(
  reg: RegistryConfig,
  ctx: RegistryContext,
  filter: { q?: string; collection?: string; choices?: 'all' },
): Promise<CatalogEntry[]> {
  const entries: CatalogEntry[] = [];
  // The descriptions in the language of ahub (AHUB_LANG, set by the extensions and the app), when
  // the catalog has translated them.
  const locale = getLocale();
  const more = [
    ...(locale === 'en' ? [] : [`&lang=${locale}`]),
    ...Object.entries(filter).map(([k, v]) => `&${k}=${encodeURIComponent(v)}`),
  ].join('');
  for (let page = 1; page <= 50; page++) {
    const res = await served(reg, ctx, `/api/v1/packages?page=${page}&pageSize=100${more}`);
    if (!res.ok) throw refused(reg, res);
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
        e.apiUrl = `${baseOf(reg)}/api/v1/packages/${it.id}`;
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
      const example: unknown = Array.isArray(it.examples) ? it.examples[0] : undefined;
      if (typeof example === 'string' && example.trim() && example.length <= 500)
        e.example = example.trim().replace(/\s+/g, ' ');
      const choice = it.choice as Record<string, unknown> | null | undefined;
      if (choice && (choice.kind === 'task' || choice.kind === 'app'))
        e.choice = {
          kind: choice.kind,
          ...(typeof choice.label === 'string' && choice.label.trim() ? { label: choice.label.trim() } : {}),
          ...(typeof choice.brand === 'string' && choice.brand.trim() ? { brand: choice.brand.trim() } : {}),
          selected: choice.selected !== false,
          connections: choice.connections !== false,
        };
      entries.push(e);
    }
    if (!body.items || body.items.length < 100) break;
  }
  return entries;
}

/** A pack: a ready-made set of packages that an Agenteca catalog offers for a job. */
export interface Pack {
  /** Its short name, for example `marketing`: `ahub add pack:marketing` installs it. */
  name: string;
  title: string;
  description?: string;
  registry: string;
  /** How many packages it installs. */
  count: number;
  /** How many more it offers, not taken unless named. */
  offeredCount?: number;
  /** Its page on the web site of the catalog. */
  webUrl?: string;
}

/** Name of a pack, as an address and a command can hold it. */
export const isPackName = (name: string): boolean => /^[a-z0-9][a-z0-9-]{0,62}$/.test(name);

/** The packs of an Agenteca server, in the language of ahub; none for the other registries. */
export async function loadPacks(reg: RegistryConfig, ctx: RegistryContext): Promise<Pack[]> {
  if (reg.kind !== 'server') return [];
  const res = await served(reg, ctx, '/api/v1/collections');
  // A server without packs, or older than them.
  if (res.status === 404) return [];
  if (!res.ok) throw refused(reg, res);
  const body = (await res.json()) as { items?: Array<Record<string, unknown>> };
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  return (body.items ?? []).flatMap((it): Pack[] => {
    const own = (it.translations as Record<string, Record<string, unknown>> | undefined)?.[getLocale()];
    const title = text(own?.title) ?? text(it.title);
    const description = text(own?.description) ?? text(it.description);
    const count = it.packageCount;
    if (typeof it.slug !== 'string' || !isPackName(it.slug) || !title) return [];
    if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return [];
    const all =
      typeof it.choiceCount === 'number' && Number.isInteger(it.choiceCount) ? it.choiceCount : count;
    if (Math.max(all, count) < 1) return [];
    return [
      {
        name: it.slug,
        title,
        ...(description ? { description } : {}),
        registry: reg.name,
        count,
        ...(all > count ? { offeredCount: all - count } : {}),
        ...(typeof it.webUrl === 'string' && /^https?:\/\//.test(it.webUrl) ? { webUrl: it.webUrl } : {}),
      },
    ];
  });
}

/**
 * The packages of a pack, in the order its catalog gives them: those it installs, and those it only
 * offers (`choice.selected` false). Servers older than the choices give the first ones alone.
 */
export async function loadPack(
  reg: RegistryConfig,
  name: string,
  ctx: RegistryContext,
): Promise<RegistryEntry[]> {
  const entries = await servedEntries(reg, ctx, { collection: name, choices: 'all' });
  return entries.map((e) => ({ ...e, registry: reg.name }));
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
