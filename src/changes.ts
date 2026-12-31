import { hookCommand } from './adapters/common.js';
import { sha256Hex, stableStringify } from './hash.js';
import type { McpDependency } from './manifest.js';
import type { HookPrimitive, PackageContent, PkgFile } from './package.js';

/**
 * What a new version of a package changes, in terms of what it brings to an assistant: the
 * question to answer before an update ("does it add a script? does it talk to a new service?").
 */

/** A file the assistant can run: a script, by its extension (type declarations are not run). */
export function isScript(path: string): boolean {
  return /\.(py|sh|bash|zsh|js|mjs|cjs|ts|rb|ps1|bat|cmd|pl)$/i.test(path) && !/\.d\.ts$/i.test(path);
}

export type ContentKind = 'skill' | 'agent' | 'command' | 'instruction' | 'hook' | 'mcp' | 'script';

export interface ContentChange {
  kind: ContentKind;
  /** Name of the item; for a script, its path in the package. */
  name: string;
  change: 'added' | 'removed' | 'changed';
  /** Hook: the commands it runs. MCP server: its command, or the address it connects to. */
  detail?: string;
  /** `detail` in the version installed, when it is another one. */
  previousDetail?: string;
  /** MCP server reached over the network (`detail` is then its address). */
  online?: boolean;
}

export interface PackageChanges {
  items: ContentChange[];
  /** Files of the package, by path. All three are empty when only the rest of its repository changed. */
  files: { added: string[]; changed: string[]; removed: string[] };
  /** Page of the code host showing the difference, for the hosts known to have one. */
  compareUrl?: string;
}

interface Item {
  hash: string;
  detail?: string;
  online?: boolean;
}

const filesHash = (files: PkgFile[]): string =>
  sha256Hex(
    files
      .map((f) => `${f.relPath}\u0000${sha256Hex(f.bytes)}`)
      .sort()
      .join('\n'),
  );

function hookDetail(h: HookPrimitive): string {
  const commands = Object.values(h.events).flatMap((groups) =>
    groups.flatMap((g) => g.hooks.map((x) => hookCommand(x).shown.trim()).filter(Boolean)),
  );
  return [...new Set(commands)].join(' ; ');
}

function mcpDetail(m: McpDependency): { detail?: string; online?: boolean } {
  if (m.command) return { detail: [m.command, ...(m.args ?? [])].join(' ') };
  return m.url ? { detail: m.url, online: true } : {};
}

function itemsOf(content: PackageContent): Map<string, Item> {
  const out = new Map<string, Item>();
  const add = (kind: ContentKind, name: string, item: Item): void =>
    void out.set(`${kind}\u0000${name}`, item);
  for (const s of content.skills) add('skill', s.name, { hash: filesHash(s.files) });
  for (const a of content.agents) add('agent', a.name, { hash: sha256Hex(a.raw) });
  for (const p of content.prompts) add('command', p.name, { hash: sha256Hex(p.raw) });
  for (const i of content.instructions) add('instruction', i.name, { hash: sha256Hex(i.raw) });
  for (const h of content.hooks) {
    const detail = hookDetail(h);
    add('hook', h.name, { hash: sha256Hex(stableStringify(h.events)), ...(detail ? { detail } : {}) });
  }
  for (const m of content.mcp) add('mcp', m.name, { hash: sha256Hex(stableStringify(m)), ...mcpDetail(m) });
  for (const f of content.sourceFiles)
    if (isScript(f.relPath)) add('script', f.relPath, { hash: sha256Hex(f.bytes) });
  return out;
}

/** Scripts among the files of a package, by path. */
export const packageScripts = (content: PackageContent): string[] =>
  content.sourceFiles.map((f) => f.relPath).filter(isScript);

/** The first things to read come first: what runs or connects, then what is read by the assistant. */
const ORDER: ContentKind[] = ['script', 'hook', 'mcp', 'skill', 'agent', 'command', 'instruction'];
const CHANGES: Array<ContentChange['change']> = ['added', 'changed', 'removed'];

export function describeChanges(before: PackageContent, after: PackageContent): PackageChanges {
  const old = itemsOf(before);
  const next = itemsOf(after);
  const items: ContentChange[] = [];
  const entry = (key: string, change: ContentChange['change'], item: Item): ContentChange => {
    const [kind, name] = key.split('\u0000') as [ContentKind, string];
    return {
      kind,
      name,
      change,
      ...(item.detail ? { detail: item.detail } : {}),
      ...(item.online ? { online: true } : {}),
    };
  };
  for (const [key, item] of next) {
    const was = old.get(key);
    if (!was) items.push(entry(key, 'added', item));
    else if (was.hash !== item.hash)
      items.push({
        ...entry(key, 'changed', item),
        ...(was.detail && was.detail !== item.detail ? { previousDetail: was.detail } : {}),
      });
  }
  for (const [key, item] of old) if (!next.has(key)) items.push(entry(key, 'removed', item));
  items.sort(
    (a, b) =>
      ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) ||
      CHANGES.indexOf(a.change) - CHANGES.indexOf(b.change) ||
      (a.name < b.name ? -1 : 1),
  );

  const hashes = (c: PackageContent) => new Map(c.sourceFiles.map((f) => [f.relPath, sha256Hex(f.bytes)]));
  const oldFiles = hashes(before);
  const newFiles = hashes(after);
  return {
    items,
    files: {
      added: [...newFiles.keys()].filter((p) => !oldFiles.has(p)).sort(),
      changed: [...newFiles]
        .filter(([p, h]) => oldFiles.has(p) && oldFiles.get(p) !== h)
        .map(([p]) => p)
        .sort(),
      removed: [...oldFiles.keys()].filter((p) => !newFiles.has(p)).sort(),
    },
  };
}

/** Page of GitHub or GitLab comparing two commits of a repository (`github.com/owner/repo`). */
export function compareUrl(repoUrl: string, from: string, to: string): string | undefined {
  if (repoUrl.startsWith('github.com/')) return `https://${repoUrl}/compare/${from}...${to}`;
  if (repoUrl.startsWith('gitlab.com/')) return `https://${repoUrl}/-/compare/${from}...${to}`;
  return undefined;
}
