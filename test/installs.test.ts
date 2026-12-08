import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  depIdentity,
  fetchWithDeadline,
  installCountOff,
  loadConfig,
  matchInstalls,
  parseDepString,
  type RegistryConfig,
  type RegistryContext,
  saveConfig,
  sendInstalls,
} from '../src/index.js';

const dirs: string[] = [];
afterAll(() => Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true }))));

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });

describe('install counts', () => {
  it('are on by default, and off with the setting, DO_NOT_TRACK or in continuous integration', () => {
    expect(installCountOff({ registries: [] }, {})).toBeUndefined();
    expect(installCountOff({ registries: [], installCount: false }, {})).toBe('config');
    expect(installCountOff({ registries: [] }, { DO_NOT_TRACK: '1' })).toBe('do-not-track');
    expect(installCountOff({ registries: [] }, { DO_NOT_TRACK: '0' })).toBeUndefined();
    expect(installCountOff({ registries: [] }, { CI: 'true' })).toBe('ci');
    expect(installCountOff({ registries: [] }, { CI: 'false' })).toBeUndefined();
    expect(installCountOff({ registries: [] }, { GITHUB_ACTIONS: 'true' })).toBe('ci');
  });

  it('keep the setting and the notice in the configuration file', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ahub-installs-'));
    dirs.push(dir);
    const env = { AHUB_CONFIG: path.join(dir, 'config.json') };
    await saveConfig({ registries: [], installCount: false, installCountNotice: true }, env);
    expect(await loadConfig(env)).toEqual({ registries: [], installCount: false, installCountNotice: true });
    await saveConfig({ registries: [] }, env);
    expect(await loadConfig(env)).toEqual({ registries: [] });
  });

  it('go only to the Agenteca catalog that lists the package, with its name there', async () => {
    const requested: string[] = [];
    const fakeFetch = (async (input: string | URL | Request) => {
      const url = String(input);
      requested.push(url);
      if (url.startsWith('https://one.example/api/v1/packages'))
        return json({ items: [{ name: 'Code Review', source: 'github.com/Acme/Review#v1.0.0' }] });
      if (url.startsWith('https://two.example/api/v1/packages'))
        return json({ items: [{ name: 'other', source: 'acme/other' }] });
      throw new Error('unreachable');
    }) as typeof fetch;
    const registries: RegistryConfig[] = [
      { name: 'one', url: 'https://one.example', kind: 'server' },
      { name: 'down', url: 'https://down.example', kind: 'server' },
      { name: 'two', url: 'https://two.example', kind: 'server' },
      { name: 'git', url: 'https://github.com/acme/marketplace', kind: 'git' },
    ];
    const ctx = { git: {}, home: os.tmpdir(), cwd: os.tmpdir(), fetch: fakeFetch } as RegistryContext;
    const reports = await matchInstalls(
      registries,
      [
        {
          identity: depIdentity(parseDepString('acme/review')),
          version: '1.0.0',
          targets: ['claude', 'cursor'],
        },
        { identity: depIdentity(parseDepString('acme/unlisted')), targets: ['claude'] },
      ],
      ctx,
    );
    expect(reports).toEqual([
      { registry: 'one', name: 'Code Review', version: '1.0.0', tool: 'claude' },
      { registry: 'one', name: 'Code Review', version: '1.0.0', tool: 'cursor' },
    ]);
    // Reading a catalog says nothing about what was installed; git registries are never read for this.
    expect(requested.every((u) => u.includes('/api/v1/packages?'))).toBe(true);
  });

  it('send the name, version and tool only, and never fail', async () => {
    const posts: Array<{ url: string; init: RequestInit }> = [];
    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).startsWith('https://down.example')) throw new Error('offline');
      posts.push({ url: String(input), init: init! });
      return new Response('{"counted":1}', { status: 202 });
    }) as typeof fetch;
    const registries: RegistryConfig[] = [
      { name: 'one', url: 'https://one.example/', kind: 'server' },
      { name: 'down', url: 'https://down.example', kind: 'server' },
    ];
    const sent = await sendInstalls(
      registries,
      [
        { registry: 'one', name: 'Code Review', version: '1.0.0', tool: 'claude' },
        { registry: 'down', name: 'x', tool: 'codex' },
      ],
      { fetch: fakeFetch },
    );
    expect(sent).toBe(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]!.url).toBe('https://one.example/api/v1/installs');
    expect(JSON.parse(String(posts[0]!.init.body))).toEqual({
      installs: [{ name: 'Code Review', version: '1.0.0', tool: 'claude' }],
    });
    expect(Object.keys(posts[0]!.init.headers as object).sort()).toEqual(['accept', 'content-type']);
  });

  it('give up on a slow catalog', async () => {
    const slow = ((_: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) =>
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
      )) as typeof fetch;
    await expect(fetchWithDeadline(20, slow)('https://slow.example')).rejects.toThrow('aborted');
  });
});
