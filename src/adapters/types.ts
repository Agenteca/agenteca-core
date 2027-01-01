import type { Diagnostic } from '../errors.js';
import type { MergedEntryRecord } from '../lockfile.js';
import type { Target } from '../manifest.js';
import type { PackageContent } from '../package.js';

export type Scope = 'project' | 'user';

/** Whole file written by an adapter. POSIX path relative to the root of the scope. */
export interface FileOp {
  path: string;
  bytes: Buffer;
  executable?: boolean;
  primitive: 'skill' | 'agent' | 'command' | 'instruction' | 'hook' | 'workflow';
  target: Target;
}

/** Entries to merge into a shared configuration file. */
export interface MergeOp {
  path: string;
  format: 'json' | 'toml';
  kind: 'mcp' | 'hooks' | 'instructions';
  target: Target;
  entries: MergedEntryRecord[];
}

/** Executable item brought to the user's attention before confirmation. */
export interface ExecutableNotice {
  kind: 'hook' | 'mcp';
  target: Target;
  name: string;
  /** Hook event, or MCP transport. */
  detail: string;
  command: string;
  /** Identity of the package that brings it (set by the installation, not by the adapters). */
  package?: string;
  /**
   * True when the same version of the package already deployed it for this tool and it is still in
   * place: this plan does not write it, and an interface may leave it out. The lockfile alone does not
   * make it true: that of a project received from someone else names programs that are not there yet.
   */
  alreadyInstalled?: boolean;
}

export interface AdapterResult {
  files: FileOp[];
  merges: MergeOp[];
  executables: ExecutableNotice[];
  diagnostics: Diagnostic[];
}

export interface AdapterContext {
  scope: Scope;
  /** Short, safe identifier of the package, used in the names of generated files. */
  packageSlug: string;
  /** Every tool that gets the package: some of them share a file. */
  targets?: readonly Target[];
  /** Writes skills to the native folders (`.github/skills`, `.cursor/skills`) rather than `.agents/skills`. */
  legacySkillPaths?: boolean;
  /** Requested subset of skills (`skills:` of the dependency). */
  skillSubset?: string[];
  /** Whether a file exists, relative to the root of the scope (to merge into the file in use). */
  exists?: (relPath: string) => boolean;
}

export type Adapter = (content: PackageContent, ctx: AdapterContext) => AdapterResult;
