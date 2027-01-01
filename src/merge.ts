import {
  applyEdits,
  type FormattingOptions,
  modify,
  type Node,
  type ParseError,
  parseTree,
} from 'jsonc-parser';
import { parse as parseToml, stringify as tomlStringify } from 'smol-toml';
import { deepEqual } from './hash.js';
import type { MergedEntryRecord } from './lockfile.js';
import { t } from './i18n.js';

const FORMAT: FormattingOptions = { insertSpaces: true, tabSize: 2, eol: '\n' };

export interface MergeConflict {
  keyPath: string[];
  reason: 'foreign' | 'modified' | 'unreadable';
  message: string;
}

export interface MergeResult {
  /** New content of the file. */
  text: string;
  /** Entries now owned by the package. */
  owned: MergedEntryRecord[];
  conflicts: MergeConflict[];
}

export interface RemoveResult {
  text: string;
  /** Entries left in place because they were edited by hand. */
  kept: MergedEntryRecord[];
}

function getIn(root: unknown, keyPath: string[]): unknown {
  let node = root;
  for (const k of keyPath) {
    if (node === null || typeof node !== 'object' || Array.isArray(node)) return undefined;
    // A name such as `constructor` is an ordinary one here, not what every object inherits.
    if (!Object.hasOwn(node, k)) return undefined;
    node = (node as Record<string, unknown>)[k];
  }
  return node;
}

/**
 * The value of a part of the document. The one of jsonc-parser writes `__proto__` as the prototype of the
 * object, where it is no longer seen: a server of that name stayed in the file once its package removed.
 */
function valueOf(node: Node): unknown {
  const parts = node.children ?? [];
  if (node.type === 'array') return parts.map(valueOf);
  if (node.type !== 'object') return node.value;
  return Object.fromEntries(
    parts.flatMap(({ children: [key, value] = [] }) => (key && value ? [[key.value, valueOf(value)]] : [])),
  );
}

function parseJson(text: string): { value: unknown; ok: boolean } {
  if (text.trim() === '') return { value: {}, ok: true };
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, { allowTrailingComma: true, disallowComments: false });
  if (errors.length > 0) return { value: undefined, ok: false };
  const value = root && valueOf(root);
  if (value === undefined) return { value: {}, ok: true };
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return { value, ok: false };
  return { value, ok: true };
}

function edit(text: string, jsonPath: Array<string | number>, value: unknown, insert = false): string {
  const base = text.trim() === '' ? '{}' : text;
  return applyEdits(
    base,
    modify(base, jsonPath, value, { formattingOptions: FORMAT, isArrayInsertion: insert }),
  );
}

function unreadable(): MergeConflict {
  return { keyPath: [], reason: 'unreadable', message: t('unreadable file (invalid JSON): left untouched') };
}

/**
 * Merges entries into a JSON (or JSONC) document through targeted edits:
 * existing content and comments are kept (only the indentation next to
 * the edit may be normalised). A key already present with another
 * value is never overwritten.
 */
export function mergeJson(existing: string | undefined, entries: MergedEntryRecord[]): MergeResult {
  let text = existing ?? '';
  const owned: MergedEntryRecord[] = [];
  const conflicts: MergeConflict[] = [];
  if (!parseJson(text).ok) return { text, owned, conflicts: [unreadable()] };

  for (const entry of entries) {
    const current = getIn(parseJson(text).value, entry.keyPath);
    if (entry.type === 'ensure') {
      if (current === undefined) text = edit(text, entry.keyPath, entry.value);
      owned.push(entry);
    } else if (entry.type === 'key') {
      if (current === undefined) {
        text = edit(text, entry.keyPath, entry.value);
        owned.push(entry);
      } else if (deepEqual(current, entry.value)) {
        owned.push(entry); // identical value already present: adopted
      } else {
        conflicts.push({
          keyPath: entry.keyPath,
          reason: 'foreign',
          message: t('"{0}" already exists with a different value', [entry.keyPath.join('.')]),
        });
      }
    } else if (entry.type === 'append') {
      if (current !== undefined && !Array.isArray(current)) {
        conflicts.push({
          keyPath: entry.keyPath,
          reason: 'foreign',
          message: t('"{0}" is not a list', [entry.keyPath.join('.')]),
        });
        continue;
      }
      const already = Array.isArray(current) && current.some((item) => deepEqual(item, entry.value));
      if (!already) {
        text =
          current === undefined
            ? edit(text, entry.keyPath, [entry.value])
            : edit(text, [...entry.keyPath, -1], entry.value, true);
      }
      owned.push(entry);
    }
  }
  if (text !== '' && !text.endsWith('\n')) text += '\n';
  return { text, owned, conflicts };
}

/** Removes the owned entries from a JSON document, if they were not edited. */
export function unmergeJson(existing: string, ownedEntries: MergedEntryRecord[]): RemoveResult {
  let text = existing;
  const kept: MergedEntryRecord[] = [];
  if (!parseJson(text).ok) return { text, kept: ownedEntries.filter((e) => e.type !== 'ensure') };

  for (const entry of ownedEntries) {
    if (entry.type === 'ensure') continue;
    const current = getIn(parseJson(text).value, entry.keyPath);
    if (current === undefined) continue;
    if (entry.type === 'key') {
      if (deepEqual(current, entry.value)) text = edit(text, entry.keyPath, undefined);
      else kept.push(entry);
    } else if (entry.type === 'append' && Array.isArray(current)) {
      const index = current.findIndex((item) => deepEqual(item, entry.value));
      if (index >= 0) text = edit(text, [...entry.keyPath, index], undefined);
      // item absent: already removed by hand, nothing to do
    }
    // Pruning: containers that became empty along the touched path.
    for (let depth = entry.keyPath.length - (entry.type === 'key' ? 1 : 0); depth >= 1; depth--) {
      const parentPath = entry.keyPath.slice(0, depth);
      const parent = getIn(parseJson(text).value, parentPath);
      const empty =
        (Array.isArray(parent) && parent.length === 0) ||
        (parent !== null &&
          typeof parent === 'object' &&
          !Array.isArray(parent) &&
          Object.keys(parent).length === 0);
      if (!empty) break;
      text = edit(text, parentPath, undefined);
    }
  }
  return { text, kept };
}

/**
 * True if the document only contains "ensure" keys (or nothing). `$schema` always counts as one:
 * up to 0.8.1, replaying an installation lost its record.
 */
export function jsonIsEffectivelyEmpty(text: string, ensured: MergedEntryRecord[]): boolean {
  const parsed = parseJson(text);
  if (!parsed.ok) return false;
  const obj = parsed.value as Record<string, unknown>;
  const ensureKeys = new Set([
    '$schema',
    ...ensured.filter((e) => e.type === 'ensure' && e.keyPath.length === 1).map((e) => e.keyPath[0]),
  ]);
  return Object.keys(obj).every((k) => ensureKeys.has(k));
}

/** True if the file still has this entry as it was written. */
export function holdsEntry(existing: string, format: 'json' | 'toml', entry: MergedEntryRecord): boolean {
  let doc: unknown;
  try {
    doc = format === 'json' ? parseJson(existing).value : parseToml(existing);
  } catch {
    return false;
  }
  const current = getIn(doc, entry.keyPath);
  return entry.type === 'append'
    ? Array.isArray(current) && current.some((item) => deepEqual(item, entry.value))
    : deepEqual(current, entry.value);
}

/**
 * True if merging these entries would write at least one of them: absent from the file, or there as
 * `recorded` by an earlier installation and different since. A key the user set to something else is
 * left alone, so it is not one of them.
 */
export function writesEntries(
  existing: string | undefined,
  format: 'json' | 'toml',
  entries: MergedEntryRecord[],
  recorded: MergedEntryRecord[] = [],
): boolean {
  let doc: unknown;
  try {
    doc = format === 'json' ? parseJson(existing ?? '').value : parseToml(existing ?? '');
  } catch {
    doc = undefined;
  }
  return entries.some((entry) => {
    if (entry.type === 'ensure') return false;
    const current = getIn(doc, entry.keyPath);
    if (current === undefined) return true;
    if (entry.type === 'append')
      return Array.isArray(current) && !current.some((item) => deepEqual(item, entry.value));
    if (deepEqual(current, entry.value)) return false;
    return recorded.some(
      (r) => r.keyPath.join('\0') === entry.keyPath.join('\0') && deepEqual(current, r.value),
    );
  });
}

// ---------------------------------------------------------------------------
// TOML: entries live in a delimited block, the rest of the file is never rewritten.

function markers(blockId: string): { start: string; end: string } {
  return {
    start: `# >>> ahub: ${blockId} (managed by ahub — do not edit; open a new table before adding anything below)`,
    end: `# <<< ahub: ${blockId}`,
  };
}

function splitBlock(
  text: string,
  blockId: string,
): { before: string; block: string | undefined; after: string } {
  const startPrefix = `# >>> ahub: ${blockId} `;
  const { end } = markers(blockId);
  const lines = text.split('\n');
  const s = lines.findIndex((l) => l.startsWith(startPrefix) || l === startPrefix.trimEnd());
  if (s === -1) return { before: text, block: undefined, after: '' };
  const e = lines.findIndex((l, i) => i > s && l.trim() === end);
  if (e === -1) return { before: text, block: undefined, after: '' };
  return {
    before: lines.slice(0, s).join('\n'),
    block: lines.slice(s + 1, e).join('\n'),
    after: lines.slice(e + 1).join('\n'),
  };
}

function renderTomlEntries(entries: MergedEntryRecord[]): string {
  return entries
    .map((e) => {
      // An item added to a list is written as an array of tables (`[[hooks]]`): TOML joins it to the
      // items of the same list declared elsewhere in the file.
      let nested: unknown = e.type === 'append' ? [e.value] : e.value;
      for (let i = e.keyPath.length - 1; i >= 0; i--) nested = { [e.keyPath[i]!]: nested };
      return tomlStringify(nested as Record<string, unknown>).trim();
    })
    .join('\n\n');
}

function joinToml(before: string, block: string | undefined, after: string, blockId: string): string {
  const parts: string[] = [];
  const b = before.trimEnd();
  if (b) parts.push(b);
  if (block !== undefined && block.trim() !== '') {
    const { start, end } = markers(blockId);
    parts.push(`${start}\n${block.trim()}\n${end}`);
  }
  const a = after.trim();
  if (a) parts.push(a);
  return parts.length > 0 ? parts.join('\n\n') + '\n' : '';
}

/** Writes (or replaces) the TOML block of a package. */
export function mergeToml(
  existing: string | undefined,
  blockId: string,
  entries: MergedEntryRecord[],
  previouslyOwned: MergedEntryRecord[],
): MergeResult {
  const text = existing ?? '';
  const { before, block, after } = splitBlock(text, blockId);
  const conflicts: MergeConflict[] = [];

  if (
    block !== undefined &&
    previouslyOwned.length > 0 &&
    block.trim() !== renderTomlEntries(previouslyOwned).trim()
  ) {
    return {
      text,
      owned: previouslyOwned,
      conflicts: [
        {
          keyPath: [],
          reason: 'modified',
          message: t('the managed block "{0}" was edited by hand', [blockId]),
        },
      ],
    };
  }
  let outside: unknown;
  try {
    outside = parseToml(`${before}\n${after}`);
  } catch {
    return {
      text,
      owned: [],
      conflicts: [
        { keyPath: [], reason: 'unreadable', message: t('unreadable file (invalid TOML): left untouched') },
      ],
    };
  }
  const owned: MergedEntryRecord[] = [];
  for (const entry of entries) {
    const current = getIn(outside, entry.keyPath);
    if (entry.type === 'append') {
      if (current !== undefined && !Array.isArray(current)) {
        conflicts.push({
          keyPath: entry.keyPath,
          reason: 'foreign',
          message: t('"{0}" is not a list', [entry.keyPath.join('.')]),
        });
      } else if (!(Array.isArray(current) && current.some((item) => deepEqual(item, entry.value)))) {
        owned.push(entry);
      }
      // identical item already in the list outside the block: nothing to write or to own
      continue;
    }
    if (current === undefined) owned.push(entry);
    else if (!deepEqual(current, entry.value)) {
      conflicts.push({
        keyPath: entry.keyPath,
        reason: 'foreign',
        message: t('"{0}" already exists with a different value', [entry.keyPath.join('.')]),
      });
    }
    // identical value outside the block: already configured by the user, nothing to write or to own
  }
  return { text: joinToml(before, renderTomlEntries(owned), after, blockId), owned, conflicts };
}

/** Removes the TOML block of a package, unless it was edited by hand. */
export function unmergeToml(
  existing: string,
  blockId: string,
  ownedEntries: MergedEntryRecord[],
): RemoveResult {
  const { before, block, after } = splitBlock(existing, blockId);
  if (block === undefined) return { text: existing, kept: [] };
  if (ownedEntries.length > 0 && block.trim() !== renderTomlEntries(ownedEntries).trim()) {
    return { text: existing, kept: ownedEntries };
  }
  return { text: joinToml(before, undefined, after, blockId), kept: [] };
}
