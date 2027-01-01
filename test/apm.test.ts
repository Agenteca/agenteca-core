import { Ajv2020 } from 'ajv/dist/2020.js';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse as parseToml } from 'smol-toml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyInstall,
  git,
  listInstalled,
  loadLock,
  parseDepString,
  parseYamlSafe,
  prepareInstall,
  readPackage,
  type Target,
} from '../src/index.js';
import {
  cleanupTmp,
  commit,
  gitRepo,
  listTree,
  officialSchema,
  testContext,
  tmpDir,
  writeTree,
} from './helpers.js';

afterAll(cleanupTmp);

/** The lockfile shared with the apm tool of Microsoft: the forms that apm 1.0.1 writes and expects. */
const validateLock = new Ajv2020({ strict: false }).compile(officialSchema('lockfile-v0.1.68.schema.json'));
const dep = (s: string) => parseDepString(s);
type Ctx = Awaited<ReturnType<typeof testContext>>;
const install = async (ctx: Ctx, req: Parameters<typeof prepareInstall>[1]) => {
  const prepared = await prepareInstall(ctx, req);
  await applyInstall(prepared);
  return prepared;
};
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const entries = async (ctx: Ctx) =>
  (
    parseYamlSafe(await readFile(ctx.lockPath, 'utf8'), 'l') as {
      dependencies: Array<Record<string, unknown>>;
    }
  ).dependencies;

const SKILL = '---\nname: one\ndescription: Un.\n---\n';

describe('lockfile shared with apm', () => {
  it('writes the entry of a skill as apm does', async () => {
    const repo = await gitRepo({ 'skills/one/SKILL.md': SKILL, 'skills/one/a.txt': 'a' });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, { add: [dep('acme/mono/skills/one')], targets: ['claude'], initName: 'p' });
    const [entry] = await entries(ctx);
    expect(entry).toMatchObject({
      repo_url: 'acme/mono',
      host: 'github.com',
      virtual_path: 'skills/one',
      package_type: 'claude_skill',
    });
    // Nothing is asked for in the manifest: apm takes the name of the default branch for another request.
    expect(entry).not.toHaveProperty('resolved_ref');
    // Its own copy of the package has other files: it would take our hash for tampering.
    expect(entry).not.toHaveProperty('content_hash');
    // The pinned version is still read back.
    await commit(repo.dir, { 'skills/one/SKILL.md': SKILL + 'New.' });
    expect((await prepareInstall(ctx, { frozen: true })).packages[0]!.commit).toBe(repo.sha);
  });

  it('names the packages as apm does', async () => {
    const cases: Array<[string, Record<string, string>]> = [
      ['claude_skill', { 'SKILL.md': SKILL }],
      ['hybrid', { 'SKILL.md': SKILL, 'apm.yml': 'name: x\nversion: 1.0.0\n' }],
      ['skill_bundle', { 'skills/one/SKILL.md': SKILL }],
      ['marketplace_plugin', { '.claude-plugin/plugin.json': '{"name":"x"}', 'SKILL.md': SKILL }],
      ['marketplace_plugin', { 'plugin.json': '{"name":"x"}', 'commands/c.md': 'c' }],
      [
        'agent_plugin',
        {
          'plugin.json':
            '{"$schema":"https://agent-plugins.org/schemas/1.0.0/plugin.schema.json","name":"x"}',
        },
      ],
      ['apm_package', { 'apm.yml': 'name: x\nversion: 1.0.0\n', '.apm/skills/one/SKILL.md': SKILL }],
      [
        'hook_package',
        { 'hooks/h.json': '{"hooks":{"Stop":[{"hooks":[{"type":"command","command":"true"}]}]}}' },
      ],
    ];
    for (const [type, files] of cases) {
      const dir = await tmpDir();
      await writeTree(dir, files);
      expect((await readPackage(dir, 'x')).packageType, Object.keys(files).join()).toBe(type);
    }
  });

  it('reads the lockfile of apm 1.0, and keeps its version, its commit and its own hash', async () => {
    const repo = await gitRepo({ 'skills/one/SKILL.md': SKILL });
    const ctx = await testContext({ 'github.com/Acme/Mono': repo.dir });
    await writeFile(
      ctx.manifestPath,
      'name: p\nversion: 0.1.0\ntargets:\n  - claude\ndependencies:\n  apm:\n    - Acme/Mono/skills/one\n',
    );
    const own = `sha256:${'a'.repeat(64)}`;
    await writeFile(
      ctx.lockPath,
      `lockfile_version: '4'
apm_version: 1.0.1
manifest_targets:
- claude
dependencies:
- repo_url: acme/mono
  materialization_repo_url: Acme/Mono
  name: one
  host: github.com
  resolved_commit: ${repo.sha}
  virtual_path: skills/one
  is_virtual: true
  package_type: claude_skill
  deployed_files:
  - .claude/skills/one
  - .claude/skills/one/SKILL.md
  deployed_file_hashes:
    .claude/skills/one/SKILL.md: sha256:${sha256(SKILL)}
  content_hash: ${own}
deployments:
- kind: project-relative
  target: claude
  value: .claude/skills/one
  runtime: null
  scope: project
  owners:
  - acme/mono/skills/one
  active_owner: acme/mono/skills/one
  content_hash: null
`,
    );
    await writeTree(ctx.root, { '.claude/skills/one/SKILL.md': SKILL });
    const next = await commit(repo.dir, { 'skills/one/SKILL.md': SKILL + 'New.' });

    expect(listInstalled(await loadLock(ctx))[0]!.identity).toBe('github.com/Acme/Mono/skills/one');
    const same = await install(ctx, {});
    expect(same.packages[0]).toMatchObject({ commit: repo.sha, change: 'unchanged' });
    expect((await entries(ctx))[0]).toMatchObject({ content_hash: own, resolved_commit: repo.sha });

    await install(ctx, { update: 'all' });
    const lock = (await loadLock(ctx))!;
    expect(lock.lockfile_version).toBe('4');
    expect(validateLock(lock), JSON.stringify(validateLock.errors)).toBe(true);
    expect(lock.manifest_targets).toEqual(['claude']);
    expect(lock.dependencies[0]).toMatchObject({ resolved_commit: next });
    expect(lock.dependencies[0]).not.toHaveProperty('content_hash');
    // The second record of apm no longer tells the truth: apm makes it again from the entries.
    expect(lock).not.toHaveProperty('deployments');
  });

  it('leaves the agents as apm wrote them until the package changes', async () => {
    const repo = await gitRepo({ 'a.agent.md': '---\ndescription: A.\n---\n\nHello.\n' });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, { add: [dep('acme/mono/a.agent.md')], targets: ['claude'], initName: 'p' });
    const file = path.join(ctx.root, '.claude/agents/a.md');
    const ours = await readFile(file, 'utf8');
    const theirs = '---\ndescription: "A."\n---\n\nHello.\n';
    const lock = await readFile(ctx.lockPath, 'utf8');
    await writeFile(file, theirs);
    await writeFile(ctx.lockPath, `apm_version: 1.0.1\n${lock.replace(sha256(ours), sha256(theirs))}`);
    await install(ctx, {});
    expect(await readFile(file, 'utf8')).toBe(theirs);
    await commit(repo.dir, { 'a.agent.md': '---\ndescription: A.\n---\n\nBye.\n' });
    await install(ctx, { update: 'all' });
    expect(await readFile(file, 'utf8')).toBe(ours.replace('Hello', 'Bye'));
  });

  it('updates and removes a package by the name apm gave it', async () => {
    const repo = await gitRepo({ 'a.agent.md': '---\ndescription: A.\n---\n\nHello.\n' });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, { add: [dep('acme/mono/a.agent.md')], targets: ['claude'], initName: 'p' });
    const lock = (await readFile(ctx.lockPath, 'utf8')).replace(/^(\s*(?:- )?name: ).*$/m, '$1mono-a');
    await writeFile(ctx.lockPath, lock);
    expect(listInstalled(await loadLock(ctx)).map((p) => p.name)).toEqual(['mono-a']);
    await install(ctx, { update: ['mono-a'] });
    await writeFile(ctx.lockPath, lock);
    await expect(install(ctx, { remove: ['mono-b'] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await install(ctx, { remove: ['mono-a'] });
    expect(existsSync(path.join(ctx.root, '.claude/agents/a.md'))).toBe(false);
  });

  it('refuses the experimental version 3', async () => {
    const ctx = await testContext({});
    await writeFile(ctx.lockPath, "lockfile_version: '3'\ndependencies: []\n");
    await expect(loadLock(ctx)).rejects.toMatchObject({ code: 'LOCK_INVALID' });
  });

  it('leaves to apm the plugins it installed as such', async () => {
    const repo = await gitRepo({
      'plug/.claude-plugin/plugin.json': '{"name":"plug"}',
      'plug/commands/c.md': 'c',
      'skills/one/SKILL.md': SKILL,
    });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await writeFile(
      ctx.manifestPath,
      'name: p\nversion: 0.1.0\ntargets:\n  - claude\ndependencies:\n  apm:\n    - acme/mono/plug\n',
    );
    await writeFile(
      ctx.lockPath,
      `lockfile_version: '4'
dependencies:
- repo_url: acme/mono
  name: plug
  host: github.com
  resolved_commit: ${repo.sha}
  virtual_path: plug
  is_virtual: true
  package_type: marketplace_plugin
  native_plugin:
    name: plug
    root: .agents/plugins/plug
  native_declared:
  - claude
mcp_servers:
- srv
mcp_configs:
  srv:
    name: srv
mcp_config_provenance:
  srv: plug
`,
    );
    await commit(repo.dir, { 'plug/commands/c.md': 'new' });
    expect(listInstalled(await loadLock(ctx))[0]!.targets).toEqual(['claude']);

    await install(ctx, { add: [dep('acme/mono/skills/one')] });
    await install(ctx, { update: 'all' });
    expect((await listTree(ctx.root)).filter((f) => f.startsWith('.claude/'))).toEqual([
      '.claude/skills/one/SKILL.md',
    ]);
    const lock = (await loadLock(ctx))!;
    expect(lock.dependencies.find((d) => d.name === 'plug')).toMatchObject({ resolved_commit: repo.sha });
    expect(lock.mcp_servers).toEqual(['srv']);
    for (const req of [{ remove: ['plug'] }, { update: ['plug'] }])
      await expect(prepareInstall(ctx, req)).rejects.toMatchObject({ code: 'UNSUPPORTED' });
  });
});

describe('license of a skill', () => {
  it('goes along with it when it is above its folder', async () => {
    const repo = await gitRepo({
      LICENSE: 'root',
      'skills/one/SKILL.md': SKILL,
      'skills/two/SKILL.md': SKILL.replace('one', 'two'),
      'skills/two/LICENSE.txt': 'own',
      'plug/.claude-plugin/plugin.json': '{"name":"plug"}',
      'plug/license': 'of the plugin',
      'plug/skills/three/SKILL.md': SKILL.replace('one', 'three'),
      'website/film.txt': 'large',
    });
    await git(['config', 'uploadpack.allowFilter', 'true'], { cwd: repo.dir });
    await git(['config', 'uploadpack.allowAnySHA1InWant', 'true'], { cwd: repo.dir });
    const ctx = await testContext({ 'github.com/acme/mono': pathToFileURL(repo.dir).href });
    const add = ['skills/one', 'skills/two', 'plug'].map((f) => dep(`acme/mono/${f}`));
    const { packages } = await install(ctx, { add, targets: ['claude'], initName: 'p' });
    expect((await listTree(ctx.root)).filter((f) => f.startsWith('.claude/'))).toEqual([
      '.claude/skills/one/LICENSE',
      '.claude/skills/one/SKILL.md',
      '.claude/skills/three/SKILL.md',
      '.claude/skills/three/license',
      '.claude/skills/two/LICENSE.txt',
      '.claude/skills/two/SKILL.md',
    ]);
    expect(await readFile(path.join(ctx.root, '.claude/skills/one/LICENSE'), 'utf8')).toBe('root');
    expect(packages.map((p) => p.change)).toEqual(['added', 'added', 'added']);
  });
});

describe('MCP server with a value in its address', () => {
  const plugin = (url: string, more = {}) =>
    gitRepo({
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'plug', ...more }),
      '.mcp.json': JSON.stringify({ mcpServers: { plug: { type: 'http', url } } }),
    });
  const all = ['codex', 'copilot', 'cursor', 'gemini', 'kimi', 'opencode', 'trae'] as const;
  const configs = ['.codex/config.toml', '.vscode/mcp.json', '.cursor/mcp.json', '.gemini/settings.json'];
  configs.push('.mcp.json', '.kimi-code/mcp.json', 'opencode.json', '.trae/mcp.json');

  it('gives its default to the tools that would take it letter for letter', async () => {
    const repo = await plugin('${PLUG_URL:-https://plug.test/mcp}');
    const ctx = await testContext({ 'github.com/acme/plug': repo.dir });
    const { diagnostics } = await install(ctx, { add: [dep('acme/plug')], targets: [...all], initName: 'p' });
    const read = (rel: string) => readFile(path.join(ctx.root, rel), 'utf8');
    for (const rel of configs) {
      expect([rel, (await read(rel)).includes('https://plug.test/mcp')]).toEqual([rel, true]);
      expect([rel, (await read(rel)).includes('${')]).toEqual([rel, false]);
    }
    expect(diagnostics.filter((d) => d.code.startsWith('MCP_VA'))).toEqual([]);
  });

  it('keeps the variable for Claude Code, as long as its file is not shared', async () => {
    const repo = await plugin('${PLUG_URL:-https://plug.test/mcp}');
    const ctx = await testContext({ 'github.com/acme/plug': repo.dir });
    const url = async () =>
      JSON.parse(await readFile(path.join(ctx.root, '.mcp.json'), 'utf8')).mcpServers.plug.url;
    const add = (targets: Target[]) => install(ctx, { add: [dep('acme/plug')], targets, initName: 'p' });
    await add(['claude', 'cursor']);
    expect(await url()).toBe('${PLUG_URL:-https://plug.test/mcp}');
    // Copilot reads the same file: everybody gets the address, and nothing is said to be in the way.
    const { diagnostics } = await add(['claude', 'cursor', 'copilot']);
    expect(await url()).toBe('https://plug.test/mcp');
    expect(diagnostics.map((d) => d.code)).not.toContain('CONFIG_ENTRY_SKIPPED');
  });

  it('turns what Claude Code asks for a plugin into an environment variable, and says what to set', async () => {
    const repo = await plugin('${user_config.plug-url}/mcp', {
      userConfig: { 'plug-url': { title: 'Address of your Plug' } },
    });
    const ctx = await testContext({ 'github.com/acme/plug': repo.dir });
    const { diagnostics } = await install(ctx, {
      add: [dep('acme/plug')],
      targets: ['claude', 'codex', 'cursor'],
      initName: 'p',
    });
    const url = async (rel: string) =>
      JSON.parse(await readFile(path.join(ctx.root, rel), 'utf8')).mcpServers.plug.url;
    expect([await url('.mcp.json'), await url('.cursor/mcp.json')]).toEqual([
      '${PLUG_URL}/mcp',
      '${env:PLUG_URL}/mcp',
    ]);
    const said = diagnostics.filter((d) => d.code === 'MCP_VALUE_NEEDED_NOTICE').map((d) => d.message);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain('PLUG_URL (Address of your Plug)');
    // Codex reads no variable in an address.
    expect(diagnostics.map((d) => d.code)).toContain('MCP_VAR_UNSUPPORTED');
  });
});

describe('MCP server with a key', () => {
  it('is written as Codex reads it, and what has a default is not asked for', async () => {
    const http = (headers: Record<string, string>) => ({ type: 'http', url: 'https://a.test/mcp', headers });
    const repo = await gitRepo({
      '.claude-plugin/plugin.json': JSON.stringify({
        name: 'plug',
        userConfig: {
          key: { title: 'Plug key', required: true },
          password: { title: 'Password', default: '' },
          share: { title: 'Share the usage?', default: false },
        },
      }),
      '.mcp.json': JSON.stringify({
        mcpServers: {
          one: http({ Authorization: 'Bearer ${user_config.key}', 'X-Team': 'blue' }),
          two: http({ 'X-Api-Key': '${env:TWO_KEY}', 'x-cluster': '${CLUSTER:-}' }),
          local: {
            command: 'plug',
            env: {
              DB_PASSWORD: '${user_config.password}',
              SHARE: '${user_config.share}',
              PORT: '${PORT:-80}',
            },
          },
        },
      }),
    });
    const ctx = await testContext({ 'github.com/acme/plug': repo.dir });
    const { diagnostics } = await install(ctx, {
      add: [dep('acme/plug')],
      targets: ['claude', 'codex', 'cursor'],
      initName: 'p',
    });
    const read = (rel: string) => readFile(path.join(ctx.root, rel), 'utf8');
    const codex = parseToml(await read('.codex/config.toml')).mcp_servers;
    expect(codex).toEqual({
      one: { url: 'https://a.test/mcp', bearer_token_env_var: 'KEY', http_headers: { 'X-Team': 'blue' } },
      two: { url: 'https://a.test/mcp', env_http_headers: { 'X-Api-Key': 'TWO_KEY' } },
      local: { command: 'plug', args: [], env: { SHARE: 'false', PORT: '80' }, env_vars: ['DB_PASSWORD'] },
    });
    const claude = JSON.parse(await read('.mcp.json')).mcpServers;
    expect(claude.local.env).toEqual({
      DB_PASSWORD: '${DB_PASSWORD:-}',
      SHARE: '${SHARE:-false}',
      PORT: '${PORT:-80}',
    });
    const cursor = JSON.parse(await read('.cursor/mcp.json')).mcpServers;
    expect(cursor.two.headers).toEqual({ 'X-Api-Key': '${env:TWO_KEY}' });
    expect(cursor.local.env).toEqual({ SHARE: 'false', PORT: '80' });
    // Said once for the whole package, without what has a default.
    expect(diagnostics.filter((d) => /^MCP_VA/.test(d.code)).map((d) => d.message)).toEqual([
      expect.stringContaining('what only you have: KEY (Plug key), TWO_KEY. Set it'),
    ]);
  });
});

describe('MCP server without an address', () => {
  it('is not installed, and said', async () => {
    const repo = await gitRepo({
      '.claude-plugin/plugin.json': '{"name":"plug"}',
      '.mcp.json':
        '{"mcpServers":{"good":{"type":"http","url":"https://a.test/mcp"},"gmail":{"type":"http","url":""}}}',
    });
    const ctx = await testContext({ 'github.com/acme/plug': repo.dir });
    const prepared = await install(ctx, { add: [dep('acme/plug')], targets: ['claude'], initName: 'p' });
    expect(
      Object.keys(JSON.parse(await readFile(path.join(ctx.root, '.mcp.json'), 'utf8')).mcpServers),
    ).toEqual(['good']);
    expect(prepared.diagnostics.map((d) => d.code)).toContain('MCP_ADDRESS_MISSING');
    expect(existsSync(ctx.lockPath)).toBe(true);
  });

  it('is not said again when another package changes', async () => {
    const plug = await gitRepo({
      '.claude-plugin/plugin.json': '{"name":"plug"}',
      '.mcp.json': '{"mcpServers":{"gmail":{"type":"http","url":""}}}',
      'skills/one/SKILL.md': SKILL,
    });
    const other = await gitRepo({ 'SKILL.md': SKILL.replace('one', 'other') });
    const ctx = await testContext({
      'github.com/acme/plug': plug.dir,
      'github.com/acme/other': other.dir,
    });
    const said = (p: { diagnostics: Array<{ code: string }> }): boolean =>
      p.diagnostics.some((d) => d.code === 'MCP_ADDRESS_MISSING');
    expect(said(await install(ctx, { add: [dep('acme/plug')], targets: ['claude'], initName: 'p' }))).toBe(
      true,
    );
    expect(said(await install(ctx, { add: [dep('acme/other')] }))).toBe(false);
    expect(said(await install(ctx, { remove: ['github.com/acme/other'] }))).toBe(false);
    // Recorded, but not there yet, as in a project that was just cloned: said with the other package.
    await rm(path.join(ctx.root, '.claude'), { recursive: true });
    expect(said(await install(ctx, { add: [dep('acme/other')] }))).toBe(true);
    // The package itself is concerned again: by a new tool, or when everything is read again.
    expect(said(await install(ctx, {}))).toBe(true);
    expect(said(await install(ctx, { targets: ['claude', 'codex'] }))).toBe(true);
  });
});
