import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { type CatalogEntry, rankEntries, relevance, searchRegistries } from '../src/index.js';

const entry = (name: string, extra: Partial<CatalogEntry> = {}): CatalogEntry => ({
  name,
  source: `acme/${name}`,
  ...extra,
});

describe('relevance of search results', () => {
  it('puts the exact name first, then names, labels and descriptions', () => {
    expect(relevance(entry('pdf'), 'pdf')).toBe(0);
    expect(relevance(entry('code-review'), 'code review')).toBe(0);
    expect(relevance(entry('openai-pdf'), 'pdf')).toBe(1);
    expect(relevance(entry('pr-review-toolkit', { tags: ['code-review'] }), 'code review')).toBe(2);
    expect(relevance(entry('canvas-design', { description: 'Posters in .png and .pdf' }), 'pdf')).toBe(3);
  });

  it('ranks by relevance, then popularity, then the order of the registries', () => {
    const ranked = rankEntries(
      [
        entry('canvas-design', { description: 'Art in .pdf', stars: 200 }),
        entry('docx', { description: 'Word, and .pdf export', stars: 200 }),
        entry('openai-pdf', { stars: 30 }),
        entry('pdf', { stars: 200 }),
        entry('pdf-tools', { stars: 90 }),
      ],
      'pdf',
    );
    expect(ranked.map((e) => e.name)).toEqual(['pdf', 'pdf-tools', 'openai-pdf', 'canvas-design', 'docx']);
  });
});

/** An Agenteca server: with `q`, it answers in its own order, as the real one does. */
const server = (answers: Record<string, string[]>, asked: string[] = []): typeof fetch =>
  (async (url: string) => {
    const q = new URL(url).searchParams.get('q') ?? '';
    asked.push(q);
    const items = (answers[q] ?? []).map((name) => ({ name, source: `acme/${name}` }));
    return new Response(JSON.stringify({ items, total: items.length }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
const agenteca = { name: 'agenteca', kind: 'server' as const, url: 'https://catalog.example' };
const context = (fetchFake: typeof fetch) =>
  ({ git: {}, home: '/nonexistent', cwd: '/nonexistent', fetch: fetchFake }) as never;

describe('searchRegistries', () => {
  it('lets an Agenteca server search: a need in plain words finds packages whose texts do not match', async () => {
    const asked: string[] = [];
    const fetchFake = server({ 'relire mon code': ['code-review', 'pr-review-toolkit'] }, asked);
    const found = await searchRegistries([agenteca], ' relire mon code ', context(fetchFake));
    expect(found.failures).toEqual([]);
    expect(asked).toEqual(['relire mon code']);
    expect(found.entries.map((e) => `${e.name}@${e.registry}`)).toEqual([
      'code-review@agenteca',
      'pr-review-toolkit@agenteca',
    ]);
  });

  it('puts first the package named exactly like the query, then the answers of the server', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ahub-search-'));
    try {
      await mkdir(path.join(dir, '.claude-plugin'));
      await writeFile(
        path.join(dir, '.claude-plugin', 'marketplace.json'),
        JSON.stringify({
          name: 'team',
          plugins: [
            { name: 'yeet', source: './yeet', description: 'Commit and push' },
            { name: 'pdf-forms', source: './forms' },
            { name: 'pdf', source: './pdf' },
          ],
        }),
      );
      const found = await searchRegistries(
        [agenteca, { name: 'team', kind: 'path', url: dir }],
        'pdf',
        context(server({ pdf: ['docx', 'openai-pdf'] })),
      );
      expect(found.entries.map((e) => e.name)).toEqual(['pdf', 'docx', 'openai-pdf', 'pdf-forms']);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('gives the whole catalog in the order of the registries when nothing is searched', async () => {
    const found = await searchRegistries([agenteca], '', context(server({ '': ['zeta', 'alpha'] })));
    expect(found.entries.map((e) => e.name)).toEqual(['zeta', 'alpha']);
  });
});
