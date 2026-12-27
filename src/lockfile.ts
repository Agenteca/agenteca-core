import { type DepRef, depIdentity, spaceRef } from './depref.js';
import { AhubError } from './errors.js';
import { normalizeEnvelope } from './hash.js';
import type { GivenNames } from './names.js';
import { parseYamlSafe, stringifyYaml } from './yaml.js';
import { t } from './i18n.js';

export const LOCK_FILE = 'apm.lock.yaml';
export const LEGACY_LOCK_FILE = 'apm.lock';
/** 3 is an experiment of the apm tool (replaced sources), outside the base format. */
const KNOWN_VERSIONS = ['1', '2', '4'] as const;
export type LockfileVersion = (typeof KNOWN_VERSIONS)[number];

/** Entry merged into a shared configuration file (hooks, MCP). */
export interface MergedEntryRecord {
  /**
   * `key`: value set at a key path; `append`: item added to a list;
   * `block`: TOML table in a delimited block; `ensure`: value set only if
   * absent and never removed (shared key, for example `version`).
   */
  type: 'key' | 'append' | 'block' | 'ensure';
  keyPath: string[];
  value: unknown;
}

/** Ownership register of a shared configuration file. */
export interface MergedFileRecord {
  path: string;
  format: 'json' | 'toml';
  kind: 'mcp' | 'hooks' | 'instructions';
  target: string;
  /** The file was created by Agenteca: it is deleted if it becomes empty again. */
  created?: boolean;
  entries: MergedEntryRecord[];
}

/** Vendor extension `x-ahub` of an entry (req-ext-001). */
export interface AhubEntryExtension {
  /**
   * Canonical hash of the package, when it is a folder or a file of a larger repository: the rest of
   * the repository is not downloaded, so `tree_sha256` (the whole tree) is not known.
   */
  tree_sha256?: string;
  targets?: string[];
  merged?: MergedFileRecord[];
  /** Names given to what the package brings, when another one of the project has the same (`names.ts`). */
  renamed?: GivenNames;
}

/** Dependency entry of the lockfile (spec §5.2). Unknown fields are kept. */
export interface LockEntry {
  repo_url?: string;
  materialization_repo_url?: string;
  alias?: string;
  host?: string;
  port?: number;
  resolved_ref?: string;
  resolved_commit?: string;
  tree_sha256?: string;
  version?: string;
  name?: string;
  virtual_path?: string;
  is_virtual?: boolean;
  depth?: number;
  resolved_by?: string;
  package_type?: string;
  skill_subset?: string[];
  deployed_files?: string[];
  deployed_file_hashes?: Record<string, string>;
  source?: 'local' | 'registry';
  /** `source: registry`: where its files come from, and their hash. Used for a private space. */
  resolved_url?: string;
  resolved_hash?: string;
  local_path?: string;
  content_hash?: string;
  is_dev?: boolean;
  constraint?: string;
  resolved_tag?: string;
  resolved_at?: string;
  declared_license?: string;
  /** The apm tool installed the package as a plugin of these tools, not as files: it alone can change it. */
  native_plugin?: unknown;
  native_declared?: string[];
  'x-ahub'?: AhubEntryExtension;
  [key: string]: unknown;
}

export interface Lockfile {
  /** Version 4 has the fields of the earlier ones: only the way `content_hash` is computed differs. */
  lockfile_version: LockfileVersion;
  generated_at?: string;
  apm_version?: string;
  dependencies: LockEntry[];
  mcp_servers?: string[];
  mcp_configs?: Record<string, unknown>;
  /** Field of the apm tool: target → MCP servers written for it. apm reads the ownership of entries from it. */
  mcp_target_servers?: Record<string, string[]>;
  local_deployed_files?: string[];
  local_deployed_file_hashes?: Record<string, string>;
  [key: string]: unknown;
}

const TOP_ORDER = [
  'lockfile_version',
  'generated_at',
  'apm_version',
  'dependencies',
  'mcp_servers',
  'mcp_configs',
  'mcp_target_servers',
  'local_deployed_files',
  'local_deployed_file_hashes',
];

const ENTRY_ORDER = [
  'repo_url',
  'materialization_repo_url',
  'alias',
  'host',
  'port',
  'registry_prefix',
  'name',
  'version',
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
  'depth',
  'resolved_by',
  'is_dev',
  'package_type',
  'declared_license',
  'skill_subset',
  'deployed_files',
  'deployed_file_hashes',
  'extensions',
];

const HASH_FIELDS = ['tree_sha256', 'content_hash', 'resolved_hash'];

const SPACE_FILES_RE = /^(.+)\/api\/v1\/spaces\/([^/]+)\/extensions\/(\d+)\/files$/;

/** Address of the files of an extension of a private space. */
export const spaceFilesUrl = (ref: DepRef): string =>
  `${ref.server}/api/v1/spaces/${ref.space}/extensions/${ref.extension}/files`;

/** The extension of a private space that an entry locks. */
export function entrySpace(entry: LockEntry): DepRef | undefined {
  if (entry.source !== 'registry') return undefined;
  const [, server, space, extension] = SPACE_FILES_RE.exec(String(entry.resolved_url ?? '')) ?? [];
  return server ? spaceRef(server, space!, extension!) : undefined;
}

/** Identity key of an entry: repository + subpath, local path, or extension of a private space. */
export function entryIdentity(entry: LockEntry): string {
  if (entry.source === 'local') return `local:${entry.local_path}`;
  const inSpace = entrySpace(entry);
  if (inSpace) return depIdentity(inSpace);
  const repo = canonicalRepoUrl(entry);
  return entry.virtual_path ? `${repo}/${entry.virtual_path}` : repo;
}

/**
 * `host/owner/repo` identity of an entry. The apm tool writes the host separately
 * (`repo_url: owner/repo`, `host: github.com`): both forms are read.
 */
export function canonicalRepoUrl(entry: LockEntry): string {
  // apm writes the name of a GitHub repository in lower case, and keeps the one of the manifest apart.
  const declared = String(entry.materialization_repo_url ?? '');
  const recorded = String(entry.repo_url);
  const repo = declared.toLowerCase() === recorded.toLowerCase() ? declared : recorded;
  const first = repo.split('/')[0] ?? '';
  // A group of GitLab may have a dot in its name: with a host apart, only that host is one.
  if (first === '_local' || (entry.host ? first === entry.host : first.includes('.'))) return repo;
  return `${entry.host ?? 'github.com'}/${repo}`;
}

export function emptyLockfile(): Lockfile {
  return { lockfile_version: '1', dependencies: [] };
}

function invalid(file: string, message: string): never {
  throw new AhubError('LOCK_INVALID', t('{0}: {1}', [file, message]), { file });
}

export function parseLockfile(text: string, file = LOCK_FILE): Lockfile {
  const data = parseYamlSafe(text, file, 'LOCK_INVALID');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    invalid(file, t('the document must be a YAML mapping (req-lk-001)'));
  }
  const lock = data as Lockfile;
  const version = String(lock.lockfile_version ?? '');
  if (!(KNOWN_VERSIONS as readonly string[]).includes(version)) {
    // req-lk-004: refuse, offering the two ways out.
    invalid(
      file,
      t(
        'lockfile version "{0}" is not recognised (supported versions: {1}). Update ahub, or regenerate the lockfile from the manifest (delete it, then run "ahub install").',
        [version, KNOWN_VERSIONS.join(', ')],
      ),
    );
  }
  lock.lockfile_version = version as LockfileVersion;
  if (!Array.isArray(lock.dependencies)) invalid(file, t('"dependencies" must be a list (req-lk-001)'));
  for (const entry of lock.dependencies) {
    if (entry === null || typeof entry !== 'object') invalid(file, t('invalid dependency entry'));
    if (entry.resolved_commit !== undefined && !/^[0-9a-f]{40}$/.test(String(entry.resolved_commit))) {
      invalid(file, t('invalid "resolved_commit" for {0}', [entryIdentity(entry)]));
    }
    for (const f of HASH_FIELDS) {
      if (typeof entry[f] === 'string') entry[f] = normalizeEnvelope(entry[f] as string);
    }
    if (entry.deployed_file_hashes) {
      for (const [p, h] of Object.entries(entry.deployed_file_hashes)) {
        entry.deployed_file_hashes[p] = normalizeEnvelope(String(h));
      }
    }
  }
  return lock;
}

function ordered(obj: Record<string, unknown>, order: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const isUnset = (v: unknown): boolean =>
    v === undefined ||
    v === null ||
    (Array.isArray(v) && v.length === 0) ||
    (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0);
  for (const k of order) if (!isUnset(obj[k])) out[k] = obj[k];
  // Unknown fields and `x-*` extensions kept (req-lk-011, req-lk-014), in a stable order.
  for (const k of Object.keys(obj).sort()) {
    if (!(k in out) && !order.includes(k) && !isUnset(obj[k])) out[k] = obj[k];
  }
  return out;
}

/**
 * Serialises the lockfile: undefined fields omitted, entries sorted by
 * (`repo_url`, `virtual_path`), version never downgraded (req-lk-002).
 */
export function serializeLockfile(lock: Lockfile, previous?: Lockfile): string {
  const needed = lock.dependencies.some((d) => d.source === 'registry') ? '2' : '1';
  const version = [needed, lock.lockfile_version, previous?.lockfile_version ?? '1'].sort().pop()!;
  const deps = [...lock.dependencies]
    .sort((a, b) => {
      const ka = `${a.repo_url ?? `~${a.local_path ?? ''}`}\u0000${a.virtual_path ?? ''}`;
      const kb = `${b.repo_url ?? `~${b.local_path ?? ''}`}\u0000${b.virtual_path ?? ''}`;
      return ka < kb ? -1 : ka > kb ? 1 : 0;
    })
    .map((d) => {
      const e: Record<string, unknown> = { ...d };
      if (Array.isArray(e.deployed_files)) e.deployed_files = [...(e.deployed_files as string[])].sort();
      if (e.deployed_file_hashes) {
        const sorted: Record<string, string> = {};
        for (const k of Object.keys(e.deployed_file_hashes as object).sort()) {
          sorted[k] = (e.deployed_file_hashes as Record<string, string>)[k]!;
        }
        e.deployed_file_hashes = sorted;
      }
      return ordered(e, ENTRY_ORDER);
    });
  const top: Record<string, unknown> = { ...lock, lockfile_version: version, dependencies: deps };
  const out = ordered(top, TOP_ORDER);
  // `dependencies` is required even when empty (req-lk-001).
  if (!('dependencies' in out)) {
    return stringifyYaml({ lockfile_version: version, dependencies: [], ...out });
  }
  return stringifyYaml(out);
}
