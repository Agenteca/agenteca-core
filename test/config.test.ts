import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  DEFAULT_REGISTRY_NAME,
  DEFAULT_REGISTRY_URL,
  effectiveRegistries,
  getLocale,
  isDefaultRegistryUrl,
  loadCatalog,
  loadConfig,
  loadPack,
  loadPacks,
  saveConfig,
  setLocale,
} from '../src/index.js';

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));
async function env(extra: Record<string, string> = {}): Promise<NodeJS.ProcessEnv> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ahub-config-'));
  dirs.push(dir);
  return { AHUB_CONFIG: path.join(dir, 'config.json'), ...extra };
}

describe('official catalog', () => {
  it('is available with no configuration', async () => {
    const e = await env();
    const config = await loadConfig(e);
    expect(config.registries).toEqual([]);
    expect(effectiveRegistries(config, e)).toEqual([
      { name: DEFAULT_REGISTRY_NAME, url: DEFAULT_REGISTRY_URL, kind: 'server', builtIn: true },
    ]);
  });

  it('takes its address from AHUB_DEFAULT_REGISTRY, and an empty value turns it off', async () => {
    const e = await env({ AHUB_DEFAULT_REGISTRY: 'http://127.0.0.1:18080/' });
    expect(effectiveRegistries({ registries: [] }, e)[0]).toMatchObject({ url: 'http://127.0.0.1:18080' });
    expect(isDefaultRegistryUrl('http://127.0.0.1:18080', e)).toBe(true);
    expect(effectiveRegistries({ registries: [] }, await env({ AHUB_DEFAULT_REGISTRY: '' }))).toEqual([]);
  });

  it('stays away once removed, and is never written to the file', async () => {
    const e = await env();
    const team = { name: 'team', url: 'https://catalog.example.org', kind: 'server' as const };
    await saveConfig({ registries: [...effectiveRegistries({ registries: [] }, e), team] }, e);
    const written = JSON.parse(await readFile(e.AHUB_CONFIG!, 'utf8'));
    expect(written).toEqual({ registries: [team] });

    await saveConfig({ registries: [team], disabledDefaults: [DEFAULT_REGISTRY_NAME] }, e);
    const config = await loadConfig(e);
    expect(config.disabledDefaults).toEqual([DEFAULT_REGISTRY_NAME]);
    expect(effectiveRegistries(config, e)).toEqual([team]);
  });

  it('gives way to a registry configured with the same name or address', () => {
    const own = { name: DEFAULT_REGISTRY_NAME, url: 'https://mirror.example.org', kind: 'server' as const };
    expect(effectiveRegistries({ registries: [own] }, {})).toEqual([own]);
    const same = { name: 'official', url: `${DEFAULT_REGISTRY_URL}/`, kind: 'server' as const };
    expect(effectiveRegistries({ registries: [same] }, {})).toEqual([same]);
  });

  it('reads files written before it existed', async () => {
    const e = await env();
    await writeFile(
      e.AHUB_CONFIG!,
      JSON.stringify({ registries: [{ name: 'x', url: '/tmp/x', kind: 'path' }] }),
    );
    const config = await loadConfig(e);
    expect(config).toEqual({ registries: [{ name: 'x', url: '/tmp/x', kind: 'path' }] });
    expect(effectiveRegistries(config, e).map((r) => r.name)).toEqual([DEFAULT_REGISTRY_NAME, 'x']);
  });
});

describe('Agenteca server registries', () => {
  it('keep the web page, the GitHub stars, the rating, the installs and the API address of each package', async () => {
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          items: [
            {
              id: 7,
              name: 'demo',
              source: 'acme/demo',
              webUrl: 'https://agenteca.example/packages/1',
              stars: 42,
              rating: { average: 4.5, count: 2 },
              examples: [' Read this\ncontract. ', 'And this one.'],
              installs: 1234,
            },
            {
              id: 'x',
              name: 'bad',
              source: 'acme/bad',
              examples: [42],
              webUrl: 'javascript:alert(1)',
              stars: -1,
              rating: { average: null, count: 0 },
              installs: 0,
            },
          ],
        }),
      )) as unknown as typeof fetch;
    const { catalog } = await loadCatalog(
      { name: 'agenteca', url: 'https://agenteca.example', kind: 'server' },
      { git: { cacheDir: os.tmpdir() }, home: os.tmpdir(), cwd: os.tmpdir(), fetch: fakeFetch },
    );
    expect(catalog.entries).toEqual([
      {
        name: 'demo',
        source: 'acme/demo',
        webUrl: 'https://agenteca.example/packages/1',
        stars: 42,
        rating: { average: 4.5, count: 2 },
        installs: 1234,
        apiUrl: 'https://agenteca.example/api/v1/packages/7',
        example: 'Read this contract.',
      },
      { name: 'bad', source: 'acme/bad' },
    ]);
  });

  it('reads the packs of an Agenteca server, and the packages of one', async () => {
    const urls: string[] = [];
    let status = 200;
    const fakeFetch = (async (url: string) => {
      urls.push(url);
      if (url.endsWith('/collections'))
        return new Response(
          JSON.stringify({
            items: [
              {
                slug: 'writing',
                title: 'Writing',
                description: ' ',
                packageCount: 2,
                webUrl: 'javascript:1',
              },
              { slug: 'UPPER', title: 'No', packageCount: 2 },
              { slug: 'empty', title: 'No', packageCount: 0 },
              { slug: 'mobile', title: 'Mobile', packageCount: 0, choiceCount: 5 },
            ],
          }),
          { status },
        );
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 3,
              name: 'demo',
              source: 'acme/demo',
              choice: { kind: 'app', label: ' Payments ', brand: 'Pay', selected: false },
            },
            { id: 4, name: 'odd', source: 'acme/odd', choice: { kind: 'other' } },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    const reg = { name: 'agenteca', url: 'https://agenteca.example/', kind: 'server' as const };
    const ctx = { git: { cacheDir: os.tmpdir() }, home: os.tmpdir(), cwd: os.tmpdir(), fetch: fakeFetch };
    expect(await loadPacks(reg, ctx)).toEqual([
      { name: 'writing', title: 'Writing', registry: 'agenteca', count: 2 },
      { name: 'mobile', title: 'Mobile', registry: 'agenteca', count: 0, offeredCount: 5 },
    ]);
    expect(await loadPack(reg, 'writing', ctx)).toEqual([
      expect.objectContaining({
        name: 'demo',
        registry: 'agenteca',
        choice: { kind: 'app', label: 'Payments', brand: 'Pay', selected: false, connections: true },
      }),
      expect.not.objectContaining({ choice: expect.anything() }),
    ]);
    expect(urls.at(-1)).toBe(
      'https://agenteca.example/api/v1/packages?page=1&pageSize=100&collection=writing&choices=all',
    );
    // An older server has none; a folder or a repository neither.
    status = 404;
    expect(await loadPacks(reg, ctx)).toEqual([]);
    expect(await loadPacks({ name: 'x', url: './x', kind: 'path' }, ctx)).toEqual([]);
    status = 500;
    await expect(loadPacks(reg, ctx)).rejects.toMatchObject({ code: 'REGISTRY_FAILED' });
  });

  it('asks an Agenteca server for the descriptions in the language of ahub', async () => {
    const urls: string[] = [];
    const fakeFetch = (async (url: string) => {
      urls.push(url);
      const fr = url.includes('lang=fr');
      return new Response(
        JSON.stringify({
          items: [
            {
              id: 3,
              name: 'demo',
              source: 'acme/demo',
              title: fr ? 'Relire du code' : ' ',
              description: fr ? 'Relecture de code' : 'Code review',
              ...(fr ? { descriptionLanguage: 'fr' } : { descriptionLanguage: null }),
            },
          ],
        }),
      );
    }) as unknown as typeof fetch;
    const reg = { name: 'agenteca', url: 'https://agenteca.example', kind: 'server' as const };
    const reqCtx = { git: { cacheDir: os.tmpdir() }, home: os.tmpdir(), cwd: os.tmpdir(), fetch: fakeFetch };
    const before = getLocale();
    try {
      setLocale('fr');
      expect((await loadCatalog(reg, reqCtx)).catalog.entries[0]).toMatchObject({
        title: 'Relire du code',
        description: 'Relecture de code',
        descriptionLanguage: 'fr',
      });
      setLocale('en');
      const en = (await loadCatalog(reg, reqCtx)).catalog.entries[0]!;
      expect(en.description).toBe('Code review');
      expect(en.descriptionLanguage).toBeUndefined();
      expect(en.title).toBeUndefined();
    } finally {
      setLocale(before);
    }
    expect(urls).toEqual([
      'https://agenteca.example/api/v1/packages?page=1&pageSize=100&lang=fr',
      'https://agenteca.example/api/v1/packages?page=1&pageSize=100',
    ]);
  });
});
