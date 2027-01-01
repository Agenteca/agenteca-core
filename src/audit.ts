/**
 * Looks again at what is already installed: a package that was fine on the day it was installed may
 * hide something that today's security rules recognise, or have been withdrawn by its catalog since.
 * Reads the files of the project only; the one request it can make is for the list of the withdrawn
 * packages, the same for everybody, and it is compared here.
 */
import { lstat, readFile } from 'node:fs/promises';
import type { RegistryConfig } from './config.js';
import { depIdentity, parseDepString } from './depref.js';
import { resolveInside } from './deploy.js';
import { AhubError, type Diagnostic } from './errors.js';
import { fileHash, sha256Hex } from './hash.js';
import { t } from './i18n.js';
import type { LockEntry, Lockfile, MergedFileRecord } from './lockfile.js';
import { holdsEntry } from './merge.js';
import { type InstalledPackage, listInstalled, loadLock, type ProjectContext } from './project.js';
import type { RegistryContext } from './registry.js';
import { type Finding, hasBlocking, type ScanInput, scanFilesInTurns } from './scan.js';
import { withoutEnd } from './text.js';

/** A package that a catalog took down and tells those who installed it about. */
export interface WithdrawnPackage {
  registry: string;
  identity: string;
  /** When, as an ISO 8601 date. */
  since?: string;
}

export interface AuditedPackage {
  identity: string;
  name: string;
  version?: string;
  resolvedTag?: string;
  direct: boolean;
  targets: string[];
  /** Files read for it, the shared configuration files included. */
  filesChecked: number;
  /** What the security rules of this version find in the files as they are now, each text once. */
  findings: Finding[];
  /** One of the findings is serious: installing it today would be refused. */
  blocked: boolean;
  /** Changed since they were installed, by hand or by another program. */
  edited: string[];
  /** No longer there. */
  missing: string[];
  withdrawn?: { registry: string; since?: string };
  /** Installed by the apm tool as a plugin of the assistant: its files are not in the project. */
  elsewhere?: true;
}

export interface InstalledAudit {
  packages: AuditedPackage[];
  /** Distinct files read. */
  filesChecked: number;
}

const MAX_WITHDRAWN = 10_000;

/** The packages that the Agenteca catalogs in use withdrew. A catalog that cannot be read is said, and skipped. */
export async function loadWithdrawn(
  registries: RegistryConfig[],
  ctx: RegistryContext,
  diagnostics: Diagnostic[] = [],
): Promise<WithdrawnPackage[]> {
  const doFetch = ctx.fetch ?? fetch;
  const read = async (reg: RegistryConfig): Promise<WithdrawnPackage[]> => {
    try {
      const res = await doFetch(`${withoutEnd(reg.url, '/')}/api/v1/withdrawn`, {
        headers: { accept: 'application/json' },
      });
      // A server of an earlier version has no such list; the site of a company, closed to those who are not
      // signed in, has no public catalog, so nothing that it could have withdrawn from one.
      if ([401, 403, 404].includes(res.status)) return [];
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { items } = (await res.json()) as { items?: unknown };
      if (!Array.isArray(items)) throw new Error('items');
      return items.slice(0, MAX_WITHDRAWN).flatMap((it: { source?: unknown; since?: unknown } | null) => {
        try {
          const identity = depIdentity(parseDepString(String(it?.source ?? '')));
          const since =
            typeof it?.since === 'string' && /^\d{4}-\d\d-\d\d/.test(it.since) ? it.since : undefined;
          return [{ registry: reg.name, identity, ...(since ? { since } : {}) }];
        } catch {
          return [];
        }
      });
    } catch {
      diagnostics.push({
        code: 'WITHDRAWN_NOT_READ',
        message: t('The catalog "{0}" did not answer: the packages it withdrew could not be checked.', [
          reg.name,
        ]),
      });
      return [];
    }
  };
  return (await Promise.all(registries.filter((r) => r.kind === 'server').map(read))).flat();
}

/** Bytes of a file of the project; undefined when it is gone, `replaced` when a link took its place. */
async function readInstalled(root: string, rel: string): Promise<Buffer | 'replaced' | undefined> {
  let abs: string;
  try {
    abs = await resolveInside(root, rel);
  } catch (e) {
    if (e instanceof AhubError) return 'replaced';
    throw e;
  }
  try {
    return (await lstat(abs)).isFile() ? await readFile(abs) : 'replaced';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return undefined;
    throw e;
  }
}

/**
 * The agents of Codex and the commands of Gemini CLI are written in TOML, each text on a single line. The
 * rules that look at what is close to what need its lines: they are given back, each with its place in the file.
 */
function unfold(toml: string): { text: string; places: Array<{ line: number; column: number }> } {
  const places = [{ line: 1, column: 1 }];
  let line = 1;
  let start = 0;
  const text = toml.replace(/\\([n"\\t])|\n/g, (found, escaped: string | undefined, at: number) => {
    if (escaped === undefined) {
      line += 1;
      start = at + 1;
    } else if (escaped !== 'n') return escaped === 't' ? '\t' : escaped;
    places.push({ line, column: at + found.length - start + 1 });
    return '\n';
  });
  return { text, places };
}

/** What the security rules find in files of an assistant, whatever the way it writes its texts. */
async function scanInstalled(inputs: ScanInput[]): Promise<Finding[]> {
  const places = new Map<string, Array<{ line: number; column: number }>>();
  const read = inputs.map((input) => {
    if (!input.path.endsWith('.toml')) return input;
    const unfolded = unfold(input.bytes.toString('utf8'));
    places.set(input.path, unfolded.places);
    return { ...input, bytes: Buffer.from(unfolded.text) };
  });
  return (await scanFilesInTurns(read)).map((f) => {
    const place = places.get(f.path)?.[f.line - 1];
    return place ? { ...f, line: place.line, column: place.column + f.column - 1 } : f;
  });
}

/** The entry as a text to scan, and the line of the file where it starts. */
function entryText(value: unknown, file: string): { text: string; line: number } {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  const words = [...text.matchAll(/"(?:command|url|args|prompt)":\s*(?:\[\s*)?("(?:[^"\\]|\\.)+")/g)].map(
    (m) => m[1]!,
  );
  const at = file.split('\n').findIndex((l) => words.some((w) => l.includes(w)));
  return { text, line: at + 1 || 1 };
}

async function auditMerged(
  root: string,
  record: MergedFileRecord,
): Promise<{ state: 'same' | 'edited' | 'missing'; findings: Finding[] }> {
  const entries = record.entries.filter((e) => e.type !== 'ensure');
  const bytes = await readInstalled(root, record.path);
  if (entries.length === 0) return { state: 'same', findings: [] };
  if (bytes === undefined) return { state: 'missing', findings: [] };
  if (bytes === 'replaced') return { state: 'edited', findings: [] };
  const file = bytes.toString('utf8');
  // What was changed there is the choice of the user: only what was installed is read.
  const there = entries.filter((e) => holdsEntry(file, record.format, e));
  const findings: Finding[] = [];
  for (const e of there) {
    const { text, line } = entryText(e.value, file);
    const found = await scanFilesInTurns([{ path: record.path, bytes: Buffer.from(text) }]);
    findings.push(...found.map((f) => ({ ...f, line, column: 1 })));
  }
  return { state: there.length < entries.length ? 'edited' : 'same', findings };
}

/** Checks each installed package. `withdrawn` comes from `loadWithdrawn`. */
export async function auditInstalled(
  ctx: ProjectContext,
  opts: { withdrawn?: WithdrawnPackage[]; lock?: Lockfile } = {},
): Promise<InstalledAudit> {
  const lock = opts.lock ?? (await loadLock(ctx));
  const seen = new Set<string>();
  const packages: AuditedPackage[] = [];
  const installed = listInstalled(lock);
  for (const [i, entry] of (lock?.dependencies ?? []).entries()) {
    const pkg = await auditPackage(ctx.root, entry, installed[i]!, seen);
    const gone = opts.withdrawn?.find((w) => w.identity.toLowerCase() === pkg.identity.toLowerCase());
    if (gone) pkg.withdrawn = { registry: gone.registry, ...(gone.since ? { since: gone.since } : {}) };
    packages.push(pkg);
  }
  return { packages, filesChecked: seen.size };
}

async function auditPackage(
  root: string,
  entry: LockEntry,
  p: InstalledPackage,
  seen: Set<string>,
): Promise<AuditedPackage> {
  const edited = new Set<string>();
  const missing = new Set<string>();
  const inputs: ScanInput[] = [];
  const texts = new Set<string>();
  let filesChecked = 0;
  const hashes = entry.deployed_file_hashes ?? {};
  const files = new Set([...Object.keys(hashes), ...p.files]);
  for (const file of files) {
    const bytes = await readInstalled(root, file.replace(/\/$/, ''));
    // The apm tool also lists the folders, without a hash.
    if (bytes === undefined) missing.add(file);
    else if (bytes === 'replaced' && hashes[file]) edited.add(file);
    if (bytes === undefined || bytes === 'replaced') continue;
    filesChecked += 1;
    seen.add(file);
    if (hashes[file] && fileHash(bytes) !== hashes[file]) edited.add(file);
    // The same text is there once per assistant: it is read, and said, once.
    const text = sha256Hex(bytes);
    if (texts.has(text)) continue;
    texts.add(text);
    inputs.push({ path: file, bytes });
  }
  const findings = await scanInstalled(inputs);
  for (const record of entry['x-ahub']?.merged ?? []) {
    const merged = await auditMerged(root, record);
    if (merged.state === 'edited') edited.add(record.path);
    if (merged.state === 'missing') missing.add(record.path);
    else {
      filesChecked += 1;
      seen.add(record.path);
    }
    for (const f of merged.findings)
      if (!findings.some((x) => x.ruleId === f.ruleId && x.message === f.message)) findings.push(f);
  }
  return {
    identity: p.identity,
    name: p.name,
    ...(p.version ? { version: p.version } : {}),
    ...(p.resolvedTag ? { resolvedTag: p.resolvedTag } : {}),
    direct: p.direct,
    targets: p.targets,
    filesChecked,
    findings,
    blocked: hasBlocking(findings),
    edited: [...edited].sort(),
    missing: [...missing].sort(),
    ...(entry.native_plugin && files.size === 0 ? { elsewhere: true as const } : {}),
  };
}
