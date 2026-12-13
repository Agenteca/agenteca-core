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

describe('searchRegistries', () => {
  it('returns the most relevant packages of an Agenteca server first', async () => {
    const items = [
      { name: 'canvas-design', source: 'a/s/canvas', description: 'Art in .png and .pdf', stars: 207 },
      { name: 'docx', source: 'a/s/docx', description: 'Word files, exported to PDF', stars: 207 },
      { name: 'openai-pdf', source: 'o/s/pdf', stars: 29 },
      { name: 'pdf', source: 'a/s/pdf', stars: 207 },
      { name: 'yeet', source: 'o/s/yeet', description: 'Commit and push' },
    ];
    const fetchFake = (async () =>
      new Response(JSON.stringify({ items, total: items.length }), {
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const found = await searchRegistries(
      [{ name: 'agenteca', kind: 'server', url: 'https://catalog.example' }],
      'pdf',
      { git: {}, home: '/nonexistent', cwd: '/nonexistent', fetch: fetchFake } as never,
    );
    expect(found.failures).toEqual([]);
    expect(found.entries.map((e) => e.name)).toEqual(['pdf', 'openai-pdf', 'canvas-design', 'docx']);
  });

  it('finds the packages of a publisher by the source', async () => {
    const items = [
      { name: 'pdf', source: 'anthropics/skills/skills/pdf' },
      { name: 'yeet', source: 'openai/skills/skills/.curated/yeet', description: 'Commit and push' },
      { name: 'code-review', source: 'anthropics/claude-plugins-official/plugins/code-review' },
    ];
    const fetchFake = (async () =>
      new Response(JSON.stringify({ items, total: items.length }), {
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    const search = async (query: string) =>
      (
        await searchRegistries(
          [{ name: 'agenteca', kind: 'server', url: 'https://catalog.example' }],
          query,
          {
            git: {},
            home: '/nonexistent',
            cwd: '/nonexistent',
            fetch: fetchFake,
          } as never,
        )
      ).entries.map((e) => e.name);
    expect(await search('anthropic')).toEqual(['pdf', 'code-review']);
    expect(await search('openai')).toEqual(['yeet']);
  });
});
