import * as fc from 'fast-check';
import { parse as parseToml, stringify } from 'smol-toml';
import { describe, expect, it } from 'vitest';
import {
  canonicalDepString,
  type DepRef,
  depIdentity,
  mergeJson,
  mergeToml,
  parseDepString,
  unmergeJson,
  unmergeToml,
} from '../src/index.js';

/**
 * Settings files and addresses made up by the hundred, where the other tests only have the ones somebody
 * thought of: what a package adds to the files of the user goes away with it, and nothing else does.
 */
const runs = { numRuns: 500 };
const name = fc.oneof(
  fc.string({ minLength: 1, maxLength: 12 }),
  fc.constantFrom('__proto__', 'constructor', 'toString', 'hooks', 'a.b', 'a b', '"q"', 'é'),
);
const word = fc.string({ maxLength: 8 });
const server = fc.record(
  { command: word, args: fc.array(word, { maxLength: 3 }), env: fc.dictionary(word, word, { maxKeys: 3 }) },
  { noNullPrototype: true },
);
const indent = fc.constantFrom(0, 2, '\t');

describe('what a package adds to a settings file, whatever the file', () => {
  it('leaves with the package: a server in a JSON file', async () => {
    const servers = fc.dictionary(name, server, { maxKeys: 3 });
    await fc.assert(
      fc.property(
        fc.dictionary(name, fc.jsonValue({ maxDepth: 2 }), { maxKeys: 4 }),
        servers,
        name,
        server,
        indent,
        (top, mine, added, value, space) => {
          fc.pre(!Object.hasOwn(mine, added) && !Object.hasOwn(top, 'mcpServers'));
          const all = Object.keys(mine).length > 0 ? { ...top, mcpServers: mine } : top;
          const before = JSON.stringify(all, null, space);
          const merged = mergeJson(before, [{ type: 'key', keyPath: ['mcpServers', added], value }]);
          expect(merged.conflicts).toEqual([]);
          const written = Object.entries(JSON.parse(merged.text).mcpServers).find(([k]) => k === added)?.[1];
          expect(JSON.stringify(written)).toBe(JSON.stringify(value));
          const removed = unmergeJson(merged.text, merged.owned);
          expect(removed.kept).toEqual([]);
          expect(JSON.stringify(JSON.parse(removed.text))).toBe(JSON.stringify(all));
        },
      ),
      runs,
    );
  });

  it('leaves with the package: a server in a TOML file', async () => {
    const value = fc.oneof(word, fc.boolean(), fc.integer({ min: -1e9, max: 1e9 }));
    const tables = fc.dictionary(name, fc.dictionary(name, value, { maxKeys: 3 }), { maxKeys: 4 });
    await fc.assert(
      fc.property(tables, name, server, (mine, added, settings) => {
        fc.pre(!Object.hasOwn(mine, 'mcp_servers'));
        const before = stringify(mine);
        const entries = [{ type: 'block' as const, keyPath: ['mcp_servers', added], value: settings }];
        const merged = mergeToml(before, 'github.com/acme/tools', entries, []);
        expect(merged.conflicts).toEqual([]);
        expect(Object.keys(parseToml(merged.text).mcp_servers as object)).toContain(added);
        const removed = unmergeToml(merged.text, 'github.com/acme/tools', merged.owned);
        expect(JSON.stringify(parseToml(removed.text))).toBe(JSON.stringify(parseToml(before)));
      }),
      runs,
    );
  });

  it('reads back the address it writes as the same package', async () => {
    const segment = fc.stringMatching(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,10}$/);
    const start = fc.constantFrom('', 'https://github.com/', 'https://git.acme.test/', 'git@host.test:');
    await fc.assert(
      fc.property(start, segment, segment, fc.array(segment, { maxLength: 2 }), (at, owner, repo, rest) => {
        let read: DepRef;
        try {
          read = parseDepString(`${at}${[owner, repo, ...rest].join('/')}#main`);
        } catch {
          return; // Refused: nothing to write.
        }
        const again = parseDepString(canonicalDepString(read));
        expect(depIdentity(again)).toBe(depIdentity(read));
        expect(canonicalDepString(again)).toBe(canonicalDepString(read));
      }),
      runs,
    );
  });
});
