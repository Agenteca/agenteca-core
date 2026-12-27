/**
 * Private spaces of an Agenteca server: a company links its own git repositories there and says who
 * sees each extension. `ahub` asks the server for the files, with the account of the person, and the
 * server gives them only to those who see the extension at that moment.
 */
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { type DepRef, depIdentity, parseDepString, serverAddress, SPACE_RE } from './depref.js';
import { AhubError } from './errors.js';
import { sha256Hex } from './hash.js';
import { getLocale, t } from './i18n.js';
import { spaceFilesUrl } from './lockfile.js';

/** The files of an extension, as its server gives them. */
export interface SpaceDelivery {
  name: string;
  /** Name of its folder, or of its repository: the name of the package when nothing in it says another. */
  folderName: string;
  commit: string;
  /** `contentFingerprint` of the package these files make. */
  fingerprint: string;
  files: Array<{ path: string; bytes: Buffer; executable: boolean }>;
}

/** What an extension is now, without its files. */
export interface SpaceExtension {
  id: number;
  name: string;
  description?: string;
  version?: string;
  license?: string;
  tools: string[];
  nativePlugin: boolean;
  /** The security check of the server found serious problems: nobody can install it. */
  blocked: boolean;
  fingerprint: string;
  /** What `ahub add` takes. */
  reference: string;
  webUrl?: string;
}

/** What people of a space can install from the public catalog. */
export type CatalogRule = 'everything' | 'accepted' | 'nothing';

/** A space whose rule limits the person. */
export interface SpaceLimit {
  /** Short name of the space, and its name. */
  space: string;
  name: string;
  rule: Exclude<CatalogRule, 'everything'>;
  /** What the space has accepted, as `ahub add` takes it. */
  accepted: string[];
}

export interface SpaceClientOptions {
  /** `fetch` that adds the account of the person to the requests for these servers. */
  fetch: typeof fetch;
  /** Servers where the person is signed in: no other is ever asked, whatever a manifest names. */
  servers: string[];
  /** Folder of the copies kept on this computer. */
  cacheDir: string;
}

const MAX_FILES = 2000;
const COPIES_KEPT = 3;

interface Refusal {
  error?: { code?: string; message?: string };
}

export class SpaceClient {
  private readonly servers: Set<string>;

  constructor(private readonly o: SpaceClientOptions) {
    this.servers = new Set(o.servers.flatMap((s) => serverAddress(s) ?? []));
  }

  private assertSignedIn(ref: DepRef): void {
    if (this.servers.has(ref.server!)) return;
    throw new AhubError(
      'AUTH_REQUIRED',
      t(
        '"{0}" comes from a private space: sign in to {1} first ("ahub login"), with an account that is in this space',
        [ref.label ?? depIdentity(ref), ref.server],
      ),
      { server: ref.server, space: ref.space },
    );
  }

  private async ask(server: string, pathAndQuery: string): Promise<Response> {
    try {
      return await this.o.fetch(`${server}${pathAndQuery}`, { headers: { accept: 'application/json' } });
    } catch (e) {
      throw new AhubError(
        'REGISTRY_FAILED',
        t('{0} unreachable: {1}', [new URL(server).host, e instanceof Error ? e.message : String(e)]),
      );
    }
  }

  private async refusal(ref: DepRef, res: Response): Promise<AhubError> {
    const { error } = (await res.json().catch(() => ({}))) as Refusal;
    const what = ref.label ?? depIdentity(ref);
    const details = { server: ref.server, space: ref.space, extension: ref.extension, reason: error?.code };
    switch (res.status) {
      case 401:
        return new AhubError(
          'AUTH_REQUIRED',
          t('your sign-in to {0} is no longer valid: sign in again ("ahub login")', [ref.server]),
          details,
        );
      case 404:
        // Nothing stays of what the person no longer sees.
        await this.forget(ref);
        return new AhubError(
          'NOT_FOUND',
          t('"{0}": the private space "{1}" has no such extension, or does not show it to you', [
            what,
            ref.space,
          ]),
          details,
        );
      default:
        if (error?.code === 'EXTENSION_BLOCKED')
          return new AhubError(
            'RESOLUTION_FAILED',
            t('"{0}": our security check found serious problems in this extension: nobody can install it', [
              what,
            ]),
            details,
          );
        if (error?.code === 'EXTENSION_TOO_LARGE')
          return new AhubError(
            'RESOLUTION_FAILED',
            t('"{0}": this extension is too large to be installed', [what]),
            details,
          );
        if (error?.code === 'EXTENSION_UNAVAILABLE')
          return new AhubError(
            'REGISTRY_FAILED',
            t(
              '"{0}": the private space cannot read its repository at the moment. Try again later, or tell an administrator of the space.',
              [what],
            ),
            { ...details, message: error.message },
          );
        if (res.status === 429)
          return new AhubError(
            'REGISTRY_FAILED',
            t('too many installations from {0} in a short time: try again in an hour', [ref.server]),
            details,
          );
        return new AhubError(
          'REGISTRY_FAILED',
          `${what}: ${error?.message ?? t('HTTP response {0}', [res.status])}`,
          details,
        );
    }
  }

  /** The files of an extension as they are now. `read`: only to look at them. */
  async files(ref: DepRef, purpose: 'install' | 'read' = 'install'): Promise<SpaceDelivery> {
    this.assertSignedIn(ref);
    const url = spaceFilesUrl(ref).slice(ref.server!.length);
    let res = await this.ask(ref.server!, `${url}?purpose=${purpose}`);
    if (res.status === 409) {
      const { error } = (await res
        .clone()
        .json()
        .catch(() => ({}))) as Refusal;
      // It changed while the server was reading it: the next answer is the new one.
      if (error?.code === 'EXTENSION_CHANGED') res = await this.ask(ref.server!, `${url}?purpose=${purpose}`);
    }
    if (!res.ok) throw await this.refusal(ref, res);
    const delivery = parseDelivery(await res.json().catch(() => undefined));
    if (!delivery)
      throw new AhubError('REGISTRY_FAILED', t('{0}: unexpected answer', [new URL(ref.server!).host]));
    await this.keep(ref, delivery).catch(() => undefined);
    return delivery;
  }

  /** What an extension is now. */
  async extension(ref: DepRef): Promise<SpaceExtension> {
    this.assertSignedIn(ref);
    const res = await this.ask(ref.server!, `/api/v1/spaces/${ref.space}/extensions/${ref.extension}`);
    if (!res.ok) throw await this.refusal(ref, res);
    const found = parseExtension(await res.json().catch(() => undefined));
    if (!found)
      throw new AhubError('REGISTRY_FAILED', t('{0}: unexpected answer', [new URL(ref.server!).host]));
    return found;
  }

  /** The extensions of a space that the person sees. */
  async extensions(server: string, space: string): Promise<SpaceExtension[]> {
    const ref: DepRef = { kind: 'space', server: serverAddress(server) ?? server, space, extension: 0 };
    this.assertSignedIn(ref);
    const res = await this.ask(ref.server!, `/api/v1/spaces/${encodeURIComponent(space)}/extensions`);
    if (!res.ok) throw await this.refusal({ ...ref, label: space }, res);
    const body = (await res.json().catch(() => ({}))) as { items?: unknown[] };
    return (Array.isArray(body.items) ? body.items : []).flatMap((x) => parseExtension(x) ?? []);
  }

  // --- Copies on this computer ----------------------------------------------------

  /** One folder for each server, so that signing out of it erases what came from it. */
  private folder(ref: Pick<DepRef, 'server' | 'space' | 'extension'>): string {
    return path.join(serverCacheDir(this.o.cacheDir, ref.server!), `${ref.space}-${ref.extension}`);
  }

  private async keep(ref: DepRef, d: SpaceDelivery): Promise<void> {
    const dir = this.folder(ref);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    // The folders above are ours too, and may date from a wider mask.
    await chmod(serverCacheDir(this.o.cacheDir, ref.server!), 0o700).catch(() => undefined);
    const file = path.join(dir, `${d.fingerprint}.json`);
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(
      temporary,
      JSON.stringify({
        ...d,
        files: d.files.map((f) => ({ ...f, content: f.bytes.toString('base64'), bytes: undefined })),
      }),
      { mode: 0o600 },
    );
    await rename(temporary, file);
    const kept = await Promise.all(
      (await readdir(dir))
        .filter((n) => n.endsWith('.json'))
        .map(async (n) => ({ n, at: (await stat(path.join(dir, n))).mtimeMs })),
    );
    for (const { n } of kept.sort((a, b) => b.at - a.at).slice(COPIES_KEPT))
      await rm(path.join(dir, n), { force: true });
  }

  /** A version installed earlier, from the copy kept on this computer. */
  async kept(ref: DepRef, fingerprint: string): Promise<SpaceDelivery | undefined> {
    if (!/^[0-9a-f]{64}$/.test(fingerprint)) return undefined;
    try {
      const text = await readFile(path.join(this.folder(ref), `${fingerprint}.json`), 'utf8');
      const delivery = parseDelivery(JSON.parse(text));
      return delivery?.fingerprint === fingerprint ? delivery : undefined;
    } catch {
      return undefined;
    }
  }

  private forget(ref: DepRef): Promise<void> {
    return rm(this.folder(ref), { recursive: true, force: true });
  }
}

const serverCacheDir = (cacheDir: string, server: string): string =>
  path.join(cacheDir, 'spaces', sha256Hex(serverAddress(server) ?? server).slice(0, 24));

/** Erases what was kept from the private spaces of a server, when the person signs out of it. */
export const forgetSpaces = (cacheDir: string, server: string): Promise<void> =>
  rm(serverCacheDir(cacheDir, server), { recursive: true, force: true });

const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

function parseDelivery(value: unknown): SpaceDelivery | undefined {
  const d = (value ?? {}) as Record<string, unknown>;
  const name = text(d.name);
  const files = Array.isArray(d.files) ? (d.files as Array<Record<string, unknown> | null>) : [];
  if (
    !name ||
    typeof d.commit !== 'string' ||
    !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(d.commit) ||
    typeof d.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(d.fingerprint) ||
    files.length === 0 ||
    files.length > MAX_FILES ||
    !files.every((f) => typeof f?.path === 'string' && typeof f.content === 'string')
  )
    return undefined;
  return {
    name,
    folderName: text(d.folderName) ?? name,
    commit: d.commit,
    fingerprint: d.fingerprint,
    files: files.map((f) => ({
      path: f!.path as string,
      bytes: Buffer.from(f!.content as string, 'base64'),
      executable: f!.executable === true,
    })),
  };
}

function parseExtension(value: unknown): SpaceExtension | undefined {
  const e = (value ?? {}) as Record<string, unknown>;
  const [name, reference] = [text(e.name), text(e.reference)];
  if (!name || !reference || !Number.isInteger(e.id) || typeof e.fingerprint !== 'string') return undefined;
  const description = text(e.description);
  const version = text(e.version);
  const license = text(e.license);
  const webUrl = text(e.webUrl);
  return {
    id: e.id as number,
    name,
    ...(description ? { description } : {}),
    ...(version ? { version } : {}),
    ...(license ? { license } : {}),
    tools: Array.isArray(e.tools) ? e.tools.map(String) : [],
    nativePlugin: e.nativePlugin === true,
    blocked: e.scan === 'blocked',
    fingerprint: e.fingerprint,
    reference,
    ...(webUrl && /^https?:\/\//.test(webUrl) ? { webUrl } : {}),
  };
}

// --- Spaces of a person, and what they accept ---------------------------------------

/** A space the person is in, with its rule for the public catalog as this person has it. */
export interface PersonSpace {
  /** Short name, as in the address of its pages. */
  space: string;
  name: string;
  role: 'admin' | 'member';
  server: string;
  webUrl?: string;
  rule: CatalogRule;
  /** With the rule `accepted`: the packages, and the packs that have them. */
  accepted: Array<{ source: string; packs: Array<{ name: string; selected: boolean }> }>;
}

const RULES: readonly string[] = ['everything', 'accepted', 'nothing'] satisfies CatalogRule[];

/**
 * The spaces of the person on a server, with what each lets them install from the public catalog.
 * Throws when the server does not answer: the caller then keeps to what it knew.
 */
export async function loadSpaces(server: string, doFetch: typeof fetch): Promise<PersonSpace[]> {
  const base = serverAddress(server) ?? server;
  const get = async (pathAndQuery: string): Promise<Record<string, unknown> | undefined> => {
    let res: Response;
    try {
      res = await doFetch(`${base}${pathAndQuery}`, { headers: { accept: 'application/json' } });
    } catch (e) {
      throw new AhubError(
        'REGISTRY_FAILED',
        t('{0} unreachable: {1}', [new URL(base).host, e instanceof Error ? e.message : String(e)]),
      );
    }
    if (res.status === 401)
      throw new AhubError(
        'AUTH_REQUIRED',
        t('your sign-in to {0} is no longer valid: sign in again ("ahub login")', [base]),
      );
    // A server without private spaces, or a space that the person has just left.
    if (res.status === 404) return undefined;
    if (!res.ok)
      throw new AhubError(
        'REGISTRY_FAILED',
        t('{0}: {1}', [new URL(base).host, t('HTTP response {0}', [res.status])]),
      );
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  };
  const listed = (await get('/api/v1/spaces'))?.items;
  const spaces = (Array.isArray(listed) ? listed : []) as Array<Record<string, unknown>>;
  const known = await Promise.all(
    spaces.map(async (s): Promise<PersonSpace | undefined> => {
      const space = text(s.slug);
      if (!space || !SPACE_RE.test(space)) return undefined;
      const webUrl = text(s.webUrl);
      const mine: PersonSpace = {
        space,
        name: text(s.name) ?? space,
        role: s.role === 'admin' ? 'admin' : 'member',
        server: base,
        ...(webUrl && /^https?:\/\//.test(webUrl) ? { webUrl } : {}),
        // A rule that this version does not know is not a wider one.
        rule: s.publicCatalog === undefined ? 'everything' : readRule(s.publicCatalog),
        accepted: [],
      };
      if (mine.rule !== 'accepted') return mine;
      const catalog = await get(`/api/v1/spaces/${space}/catalog?lang=${getLocale()}`);
      if (!catalog) return undefined;
      mine.rule = readRule(catalog.rule);
      mine.accepted = (Array.isArray(catalog.accepted) ? catalog.accepted : []).flatMap(
        (x: Record<string, unknown>) => {
          const source = text(x.source);
          const packs = (Array.isArray(x.packs) ? x.packs : []) as Array<Record<string, unknown>>;
          return source
            ? [
                {
                  source,
                  packs: packs.flatMap((k) =>
                    typeof k.slug === 'string' ? [{ name: k.slug, selected: k.selected !== false }] : [],
                  ),
                },
              ]
            : [];
        },
      );
      return mine;
    }),
  );
  return known.filter((s) => s !== undefined);
}

const readRule = (v: unknown): CatalogRule => (RULES.includes(String(v)) ? (v as CatalogRule) : 'nothing');

/** The spaces that limit the person. */
export const limitsOf = (spaces: PersonSpace[]): SpaceLimit[] =>
  spaces.flatMap(({ space, name, rule, accepted }) =>
    rule === 'everything' ? [] : [{ space, name, rule, accepted: accepted.map((a) => a.source) }],
  );

/** Same folder of the same repository: GitHub does not tell upper case from lower case in its name. */
const placeOf = (ref: DepRef): string => {
  if (ref.kind !== 'git') return depIdentity(ref);
  // Where the repository ends is not always known: only GitHub needs it, where it always is.
  const github = ref.host === 'github.com';
  const identity = github
    ? [ref.repoUrl!.toLowerCase(), ...(ref.virtualPath ? [ref.virtualPath] : [])].join('/')
    : depIdentity(ref);
  return `${ref.port ?? ''}:${identity}`;
};

/**
 * The first space that does not let the person install this package. What comes from a private space,
 * or from a folder of this computer, is not of the public catalog. Every space must agree.
 */
export function refusedBy(ref: DepRef, limits: SpaceLimit[] | undefined): SpaceLimit | undefined {
  if (!limits?.length || ref.kind === 'local' || ref.kind === 'space') return undefined;
  const place = placeOf(ref);
  return limits.find(
    (l) =>
      l.rule === 'nothing' ||
      !l.accepted.some((source) => {
        try {
          return placeOf(parseDepString(source)) === place;
        } catch {
          return false;
        }
      }),
  );
}

export interface RefusedPackage {
  package: string;
  /** Short name and name of the space that refuses it, and its rule. */
  space: string;
  name: string;
  rule: SpaceLimit['rule'];
}

/** The refusal of one or more packages, all named at once. */
export function notAccepted(refused: RefusedPackage[]): AhubError {
  const bySpace = new Map<string, RefusedPackage[]>();
  for (const r of refused) bySpace.set(r.space, [...(bySpace.get(r.space) ?? []), r]);
  const messages = [...bySpace.values()].map((of) => {
    const names = of.map((r) => r.package).join(', ');
    return of[0]!.rule === 'nothing'
      ? t('your private space "{0}" lets you install only its own extensions, not {1}', [of[0]!.name, names])
      : t(
          'your private space "{0}" lets you install only the extensions it has accepted, not {1}. An administrator of the space can accept more.',
          [of[0]!.name, names],
        );
  });
  return new AhubError('NOT_ACCEPTED', messages.join(' '), { refused });
}
