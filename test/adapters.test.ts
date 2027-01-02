import { mkdir, readFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { afterAll, describe, expect, it } from 'vitest';
import {
  ADAPTERS,
  applyDeploy,
  detectTargets,
  type PackageOps,
  prepareDeploy,
  type PriorPackageState,
  readPackage,
  splitFrontmatter,
  type Target,
} from '../src/index.js';
import { cleanupTmp, demoPackage, listTree, tmpDir, writeTree } from './helpers.js';

const skillMd = (name: string): string => `---\nname: ${name}\ndescription: The skill ${name}.\n---\nText.\n`;

afterAll(cleanupTmp);

async function demoContent() {
  const dir = await tmpDir('ahub-pkg-');
  await writeTree(dir, demoPackage());
  return readPackage(dir, 'demo-pack');
}

/** Deploys the demonstration package for a target, then removes it entirely. */
async function deployAndRemove(
  target: Target,
  scope: 'project' | 'user' = 'project',
  seed: Record<string, string> = {},
) {
  const root = await tmpDir(`ahub-${target}-`);
  await writeTree(root, seed);
  const before = await listTree(root);
  const content = await demoContent();
  const res = ADAPTERS[target](content, { scope, packageSlug: 'demo-pack' });
  const ops: PackageOps = {
    identity: 'github.com/acme/demo-pack',
    name: 'demo-pack',
    files: res.files,
    merges: res.merges,
  };

  const install = await prepareDeploy(root, [ops], []);
  expect(install.plan.conflicts).toEqual([]);
  await applyDeploy(install);
  const deployed = await listTree(root);
  const read = (rel: string) => readFile(path.join(root, rel), 'utf8');
  const snapshot: Record<string, string> = {};
  for (const f of deployed) snapshot[f] = await read(f);

  const record = install.records.get(ops.identity)!;
  const prior: PriorPackageState[] = [{ identity: ops.identity, files: record.files, merged: record.merged }];
  const removal = await prepareDeploy(root, [], prior);
  expect(removal.plan.conflicts).toEqual([]);
  await applyDeploy(removal);
  const after = await listTree(root);
  return { res, deployed, snapshot, before, after, root };
}

describe('package reading', () => {
  it('discovers every primitive of an APM package', async () => {
    const c = await demoContent();
    expect(c.layout).toBe('apm_package');
    expect(c.skills.map((s) => s.name)).toEqual(['hello-skill']);
    expect(c.skills[0]!.files.map((f) => f.relPath)).toEqual(['SKILL.md', 'references/notes.md']);
    expect(c.agents.map((a) => a.name)).toEqual(['reviewer']);
    expect(c.prompts.map((p) => p.name)).toEqual(['summarize']);
    expect(c.instructions.map((i) => i.name)).toEqual(['style']);
    expect(Object.keys(c.hooks[0]!.events)).toEqual(['PreToolUse', 'Stop']);
    expect(c.mcp.map((m) => m.name)).toEqual(['demo-server']);
    // Its token is in an environment variable: whoever installs it is told.
    expect(c.diagnostics.map((d) => d.code)).toEqual(['MCP_VALUE_NEEDED_NOTICE']);
  });

  it('reads a lone SKILL.md repository, a collection of skills and a Claude plugin', async () => {
    const bundle = await tmpDir();
    await writeTree(bundle, {
      'SKILL.md': '---\nname: solo\ndescription: Seul.\n---\nCorps\n',
      'scripts/run.sh': '#!/bin/sh\n',
    });
    const b = await readPackage(bundle, 'solo-repo');
    expect(b.layout).toBe('skill_bundle');
    expect(b.skills[0]).toMatchObject({ name: 'solo', sourceDir: '.' });

    const coll = await tmpDir();
    await writeTree(coll, {
      'skills/a/SKILL.md': '---\nname: a\ndescription: A.\n---\n',
      'skills/b/SKILL.md': '---\nname: b\ndescription: B.\n---\n',
    });
    expect((await readPackage(coll, 'coll')).skills.map((s) => s.name)).toEqual(['a', 'b']);

    const plugin = await tmpDir();
    await writeTree(plugin, {
      '.claude-plugin/plugin.json': JSON.stringify({ name: 'my-plugin', version: '2.0.0' }),
      'skills/s/SKILL.md': '---\nname: s\ndescription: S.\n---\n',
      'agents/helper.md': '---\nname: helper\ndescription: Aide.\n---\nCorps\n',
      'commands/go.md': 'Fais-le.\n',
      'hooks/hooks.json': JSON.stringify({
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo ok' }] }] },
      }),
      '.mcp.json': JSON.stringify({ mcpServers: { p: { command: 'node', args: ['s.js'] } } }),
    });
    const p = await readPackage(plugin, 'x');
    expect(p).toMatchObject({ layout: 'plugin', name: 'my-plugin', version: '2.0.0' });
    expect([p.skills.length, p.agents.length, p.prompts.length, p.hooks.length, p.mcp.length]).toEqual([
      1, 1, 1, 1, 1,
    ]);
  });

  it('skips symbolic links and reports non-conforming skills', async () => {
    const dir = await tmpDir();
    await writeTree(dir, { 'skills/Bad_Name/SKILL.md': '---\nname: other\n---\n' });
    await symlink('/etc/passwd', path.join(dir, 'skills', 'Bad_Name', 'leak.txt'));
    const c = await readPackage(dir, 'x');
    expect(c.skills[0]!.files.map((f) => f.relPath)).toEqual(['SKILL.md']);
    const codes = c.diagnostics.map((d) => d.code);
    expect(codes).toContain('SYMLINK_SKIPPED');
    expect(codes).toContain('SKILL_NAME_MISMATCH');
    expect(codes).toContain('SKILL_DESCRIPTION_INVALID');
  });

  it('refuses a folder with no recognised layout', async () => {
    const dir = await tmpDir();
    await writeTree(dir, { 'README.md': 'rien' });
    await expect(readPackage(dir, 'x')).rejects.toThrowError(/no skill or other extension was found in "x"/);
    // A template is there to be copied, and a folder that is hidden is not for the visitors.
    await writeTree(dir, { 'template/SKILL.md': skillMd('template'), '.drafts/SKILL.md': skillMd('drafts') });
    await expect(readPackage(dir, 'x')).rejects.toMatchObject({ code: 'PACKAGE_INVALID' });
  });

  it('finds the skills of a repository that arranges them otherwise', async () => {
    const read = async (files: Record<string, string>) => {
      const dir = await tmpDir();
      await writeTree(dir, files);
      const c = await readPackage(dir, 'x');
      // What a catalog gives of it is enough to find them again, without the repository.
      const copy = await tmpDir();
      await writeTree(copy, Object.fromEntries(c.sourceFiles.map((f) => [f.relPath, f.bytes.toString()])));
      const again = await readPackage(copy, 'x');
      expect(again.skills.map((s) => s.sourceDir)).toEqual(c.skills.map((s) => s.sourceDir));
      expect(c.packageType).toBe(
        '.claude-plugin/marketplace.json' in files ? 'marketplace_plugin' : 'skill_bundle',
      );
      return c.skills.map((s) => s.sourceDir);
    };
    const themes = {
      'skills/godot/shaders/SKILL.md': skillMd('shaders'),
      'skills/unity/tests/SKILL.md': skillMd('tests'),
      'web/SKILL.md': skillMd('web'),
    };
    expect(await read(themes)).toEqual(['skills/godot/shaders', 'skills/unity/tests']);
    expect(
      await read({
        'pdf/SKILL.md': skillMd('pdf'),
        'docs/a.md': '',
        '.claude/skills/own/SKILL.md': skillMd('own'),
      }),
    ).toEqual(['pdf']);
    expect(await read({ '.claude/skills/own/SKILL.md': skillMd('own') })).toEqual(['.claude/skills/own']);
    // The usual folder comes first, and a folder inside a skill is not another one.
    expect(
      await read({ 'skills/a/SKILL.md': skillMd('a'), 'skills/a/b/SKILL.md': skillMd('b'), ...themes }),
    ).toEqual(['skills/a']);
    // A marketplace of one folder is that folder.
    const inFolder = JSON.stringify({ name: 'm', plugins: [{ name: 'one', source: './plugin' }] });
    const dir = await tmpDir();
    await writeTree(dir, {
      '.claude-plugin/marketplace.json': inFolder,
      'plugin/.claude-plugin/plugin.json': JSON.stringify({ name: 'one', version: '1.2.0' }),
      'plugin/skills/a/SKILL.md': skillMd('a'),
    });
    expect(await readPackage(dir, 'x')).toMatchObject({ name: 'one', version: '1.2.0', layout: 'plugin' });
    expect((await readPackage(dir, 'x')).skills.map((s) => s.sourceDir)).toEqual(['skills/a']);
    // Never through a link, which could lead out of the repository.
    const away = await tmpDir();
    await writeTree(away, { 'plugin/skills/a/SKILL.md': skillMd('a') });
    const linked = await tmpDir();
    await writeTree(linked, {
      '.claude-plugin/marketplace.json': inFolder.replace('./plugin', './out/plugin'),
    });
    await symlink(away, path.join(linked, 'out'));
    expect(await readPackage(linked, 'x')).toMatchObject({ skills: [], choices: ['./out/plugin'] });
    // A marketplace whose only entry is the whole repository.
    const listed = JSON.stringify({ name: 'm', plugins: [{ name: 'all', source: './' }] });
    expect(await read({ ...themes, '.claude-plugin/marketplace.json': listed })).toEqual([
      'skills/godot/shaders',
      'skills/unity/tests',
    ]);
  });
});

describe('adaptateur Claude Code', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('claude');
    expect(deployed).toEqual([
      '.claude/agents/reviewer.md',
      '.claude/commands/summarize.md',
      '.claude/rules/style.md',
      '.claude/settings.json',
      '.claude/skills/hello-skill/SKILL.md',
      '.claude/skills/hello-skill/references/notes.md',
      '.mcp.json',
    ]);
    const agent = splitFrontmatter(snapshot['.claude/agents/reviewer.md']!, 'a');
    expect(agent.frontmatter).toEqual({
      name: 'reviewer',
      description: 'Relit le code.',
      tools: 'read, search',
      model: 'sonnet',
    });
    expect(agent.body.trim()).toBe('Tu relis le code avec soin.');
    expect(splitFrontmatter(snapshot['.claude/rules/style.md']!, 'r').frontmatter).toEqual({
      paths: ['**/*.ts'],
    });
    expect(JSON.parse(snapshot['.claude/settings.json']!)).toEqual({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
      },
    });
    expect(JSON.parse(snapshot['.mcp.json']!)).toEqual({
      mcpServers: {
        'demo-server': {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual(['AGENT_CAPABILITY_NOT_PRESERVED']);
    expect(res.executables.map((e) => `${e.kind}:${e.detail}`)).toEqual([
      'hook:PreToolUse',
      'hook:Stop',
      'mcp:stdio',
    ]);
    expect(after).toEqual([]);
  });

  it('preserves an existing configuration, on deployment as on removal', async () => {
    const settings =
      JSON.stringify(
        {
          permissions: { allow: ['Bash(ls:*)'] },
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo perso' }] }] },
        },
        null,
        2,
      ) + '\n';
    const { snapshot, after, root } = await deployAndRemove('claude', 'project', {
      '.claude/settings.json': settings,
      '.claude/agents/mine.md': 'à moi\n',
    });
    const merged = JSON.parse(snapshot['.claude/settings.json']!);
    expect(merged.permissions).toEqual({ allow: ['Bash(ls:*)'] });
    expect(merged.hooks.Stop).toHaveLength(2);
    expect(after).toEqual(['.claude/agents/mine.md', '.claude/settings.json']);
    expect(JSON.parse(await readFile(path.join(root, '.claude/settings.json'), 'utf8'))).toEqual(
      JSON.parse(settings),
    );
  });

  it('warns about the tools of an agent only when Claude Code may read them otherwise', async () => {
    const codes = async (tools: string) => {
      const dir = await tmpDir();
      await writeTree(dir, {
        '.apm/agents/a.agent.md': `---\nname: a\ndescription: A.\ntools: ${tools}\n---\nBody\n`,
      });
      await writeTree(dir, { 'apm.yml': 'name: a\nversion: 1.0.0\n' });
      const { files, diagnostics } = ADAPTERS.claude(await readPackage(dir, 'a'), {
        scope: 'project',
        packageSlug: 'a',
      });
      const { frontmatter } = splitFrontmatter(files[0]!.bytes.toString(), 'a');
      return [frontmatter!.tools, ...diagnostics.map((d) => d.code)];
    };
    const own = 'Read, Bash(git log:*, git diff:*), mcp__github__*, mcp__*__search';
    expect(await codes(own)).toEqual([own]);
    expect(await codes('[Read, "Bash(git diff:*)"]')).toEqual(['Read, Bash(git diff:*)']);
    // Names of another product: Claude Code knows none of them, or not all.
    for (const other of ['read, search', 'Read, web/fetch', 'Read, bash(ls)'])
      expect(await codes(other)).toEqual([other, 'AGENT_CAPABILITY_NOT_PRESERVED']);
  });

  it('writes MCP to ~/.claude.json in user scope', async () => {
    const { deployed, after } = await deployAndRemove('claude', 'user');
    expect(deployed).toContain('.claude.json');
    expect(deployed).not.toContain('.mcp.json');
    expect(after).toEqual([]);
  });
});

describe('adaptateur Codex', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('codex');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.agents/skills/summarize/SKILL.md',
      '.codex/agents/reviewer.toml',
      '.codex/config.toml',
      '.codex/hooks.json',
    ]);
    const agent = parseToml(snapshot['.codex/agents/reviewer.toml']!) as Record<string, unknown>;
    expect(agent).toEqual({
      name: 'reviewer',
      description: 'Relit le code.',
      model: 'sonnet',
      developer_instructions: 'Tu relis le code avec soin.\n',
    });
    const config = parseToml(snapshot['.codex/config.toml']!) as any;
    expect(config.mcp_servers['demo-server']).toEqual({
      command: 'npx',
      args: ['-y', '@example/demo-mcp'],
      env_vars: ['DEMO_TOKEN'],
    });
    expect(JSON.parse(snapshot['.codex/hooks.json']!).hooks.PreToolUse[0].matcher).toBe('Bash');
    expect(splitFrontmatter(snapshot['.agents/skills/summarize/SKILL.md']!, 's').frontmatter).toEqual({
      name: 'summarize',
      description: 'Résume un fichier.',
    });
    const codes = res.diagnostics.map((d) => d.code);
    expect(codes).toContain('AGENT_CAPABILITY_NOT_PRESERVED');
    expect(codes).toContain('INSTRUCTION_UNSUPPORTED');
    expect(after).toEqual([]);
  });

  it('preserves an existing config.toml', async () => {
    const existing = 'model = "gpt-5"\n\n[mcp_servers.perso]\ncommand = "x"\n';
    const { snapshot, after, root } = await deployAndRemove('codex', 'project', {
      '.codex/config.toml': existing,
    });
    const merged = parseToml(snapshot['.codex/config.toml']!) as any;
    expect(merged.model).toBe('gpt-5');
    expect(Object.keys(merged.mcp_servers).sort()).toEqual(['demo-server', 'perso']);
    expect(after).toEqual(['.codex/config.toml']);
    expect(await readFile(path.join(root, '.codex/config.toml'), 'utf8')).toBe(existing);
  });
});

describe('adaptateur GitHub Copilot', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('copilot');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.github/agents/reviewer.agent.md',
      '.github/hooks/demo-pack-notify.json',
      '.github/instructions/style.instructions.md',
      '.github/prompts/summarize.prompt.md',
      '.mcp.json',
      '.vscode/mcp.json',
    ]);
    // Copilot has no per-tool matcher: the filtered hook is skipped rather than widened.
    expect(JSON.parse(snapshot['.github/hooks/demo-pack-notify.json']!)).toEqual({
      version: 1,
      hooks: { agentStop: [{ type: 'command', bash: 'echo fin' }] },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual(['HOOK_MATCHER_UNSUPPORTED']);
    expect(JSON.parse(snapshot['.vscode/mcp.json']!)).toEqual({
      servers: {
        'demo-server': {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${env:DEMO_TOKEN}' },
        },
      },
    });
    // The form of Claude Code, which reads the same file and refuses a remote server with `tools`.
    expect(JSON.parse(snapshot['.mcp.json']!)).toEqual({
      mcpServers: {
        'demo-server': {
          type: 'stdio',
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(after).toEqual([]);
  });

  it('keeps the list of allowed tools of a server, when the package gives one', async () => {
    const content = await demoContent();
    content.mcp[0]!.tools = ['search'];
    const res = ADAPTERS.copilot(content, { scope: 'project', packageSlug: 'demo-pack' });
    const entry = res.merges.find((m) => m.path === '.mcp.json')!.entries[0]!;
    expect(entry.value).toMatchObject({ command: 'npx', tools: ['search'] });
  });

  it('moves the servers of an older version out of .github/mcp.json', async () => {
    const root = await tmpDir('ahub-copilot-');
    const mine = { mcpServers: { mine: { type: 'http', url: 'https://mine.example/mcp' } } };
    const old = { type: 'local', command: 'npx', args: ['-y', '@example/demo-mcp'], tools: ['*'] };
    await writeTree(root, {
      '.github/mcp.json': JSON.stringify({ mcpServers: { ...mine.mcpServers, 'demo-server': old } }, null, 2),
    });
    const res = ADAPTERS.copilot(await demoContent(), { scope: 'project', packageSlug: 'demo-pack' });
    const identity = 'github.com/acme/demo-pack';
    const prepared = await prepareDeploy(
      root,
      [{ identity, name: 'demo-pack', files: res.files, merges: res.merges }],
      [
        {
          identity,
          files: {},
          merged: [
            {
              path: '.github/mcp.json',
              format: 'json',
              kind: 'mcp',
              target: 'copilot',
              entries: [{ type: 'key', keyPath: ['mcpServers', 'demo-server'], value: old }],
            },
          ],
        },
      ],
    );
    expect(prepared.plan.conflicts).toEqual([]);
    await applyDeploy(prepared);
    const read = async (rel: string) => JSON.parse(await readFile(path.join(root, rel), 'utf8'));
    expect(await read('.github/mcp.json')).toEqual(mine);
    expect(Object.keys((await read('.mcp.json')).mcpServers)).toEqual(['demo-server']);
  });

  it('uses ~/.copilot in user scope', async () => {
    const { deployed, after } = await deployAndRemove('copilot', 'user');
    expect(deployed).toContain('.copilot/agents/reviewer.agent.md');
    expect(deployed).toContain('.copilot/mcp-config.json');
    expect(deployed).not.toContain('.vscode/mcp.json');
    expect(after).toEqual([]);
  });
});

describe('adaptateur Cursor', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after } = await deployAndRemove('cursor');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.cursor/agents/reviewer.md',
      '.cursor/commands/summarize.md',
      '.cursor/hooks.json',
      '.cursor/mcp.json',
      '.cursor/rules/style.mdc',
    ]);
    expect(splitFrontmatter(snapshot['.cursor/rules/style.mdc']!, 'r').frontmatter).toEqual({
      description: 'Style de code.',
      globs: '**/*.ts',
      alwaysApply: false,
    });
    expect(JSON.parse(snapshot['.cursor/hooks.json']!)).toEqual({
      version: 1,
      hooks: {
        preToolUse: [{ command: 'echo avant', type: 'command', timeout: 5, matcher: 'Bash' }],
        stop: [{ command: 'echo fin', type: 'command' }],
      },
    });
    expect(JSON.parse(snapshot['.cursor/mcp.json']!).mcpServers['demo-server'].env).toEqual({
      DEMO_TOKEN: '${env:DEMO_TOKEN}',
    });
    expect(after).toEqual([]);
  });

  it('keeps existing hooks and the shared version key', async () => {
    const existing =
      JSON.stringify({ version: 1, hooks: { stop: [{ command: 'echo perso' }] } }, null, 2) + '\n';
    const { after, root } = await deployAndRemove('cursor', 'project', { '.cursor/hooks.json': existing });
    expect(after).toEqual(['.cursor/hooks.json']);
    expect(JSON.parse(await readFile(path.join(root, '.cursor/hooks.json'), 'utf8'))).toEqual(
      JSON.parse(existing),
    );
  });
});

describe('adaptateur OpenCode', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { res, deployed, snapshot, after } = await deployAndRemove('opencode');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.opencode/agents/reviewer.md',
      '.opencode/commands/summarize.md',
      '.opencode/instructions/style.md',
      'opencode.json',
    ]);
    expect(splitFrontmatter(snapshot['.opencode/agents/reviewer.md']!, 'a').frontmatter).toEqual({
      description: 'Relit le code.',
      mode: 'subagent',
    });
    expect(JSON.parse(snapshot['opencode.json']!)).toEqual({
      $schema: 'https://opencode.ai/config.json',
      instructions: ['.opencode/instructions/style.md'],
      mcp: {
        servers: {
          'demo-server': {
            type: 'local',
            command: ['npx', '-y', '@example/demo-mcp'],
            environment: { DEMO_TOKEN: '{env:DEMO_TOKEN}' },
          },
        },
      },
    });
    // Hooks have no equivalent; "sonnet" is no OpenCode model; "applyTo" cannot be kept.
    expect(res.diagnostics.map((d) => d.code).sort()).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'HOOK_TARGET_UNSUPPORTED',
      'INSTRUCTION_SCOPE_WIDENED',
    ]);
    expect(res.executables.map((e) => e.kind)).toEqual(['mcp']);
    expect(after).toEqual([]);
  });

  it('uses ~/.config/opencode in user scope', async () => {
    const { deployed } = await deployAndRemove('opencode', 'user');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.config/opencode/agents/reviewer.md',
      '.config/opencode/commands/summarize.md',
      '.config/opencode/instructions/style.md',
      '.config/opencode/opencode.json',
    ]);
  });

  it('merges into an existing opencode.jsonc, keeps its comments and gives it back as it was', async () => {
    const existing = '{\n  // mon modèle\n  "model": "anthropic/claude-sonnet-5-5"\n}\n';
    const root = await tmpDir('ahub-opencode-jsonc-');
    await writeTree(root, { 'opencode.jsonc': existing });
    const res = ADAPTERS.opencode(await demoContent(), {
      scope: 'project',
      packageSlug: 'demo-pack',
      exists: (rel) => rel === 'opencode.jsonc',
    });
    expect([...new Set(res.merges.map((m) => m.path))]).toEqual(['opencode.jsonc']);
    const ops: PackageOps = {
      identity: 'github.com/acme/demo-pack',
      name: 'demo-pack',
      files: res.files,
      merges: res.merges,
    };
    const install = await prepareDeploy(root, [ops], []);
    await applyDeploy(install);
    const merged = await readFile(path.join(root, 'opencode.jsonc'), 'utf8');
    expect(merged).toContain('// mon modèle');
    expect(merged).toContain('"demo-server"');
    expect(await listTree(root)).not.toContain('opencode.json');
    const record = install.records.get(ops.identity)!;
    await applyDeploy(
      await prepareDeploy(root, [], [{ identity: ops.identity, files: record.files, merged: record.merged }]),
    );
    expect(await readFile(path.join(root, 'opencode.jsonc'), 'utf8')).toBe(existing);
  });
});

describe('adaptateur Qwen Code', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('qwen');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.qwen/agents/reviewer.md',
      '.qwen/commands/summarize.md',
      '.qwen/settings.json',
    ]);
    expect(splitFrontmatter(snapshot['.qwen/agents/reviewer.md']!, 'a').frontmatter).toEqual({
      name: 'reviewer',
      description: 'Relit le code.',
      tools: ['read', 'search'],
    });
    expect(JSON.parse(snapshot['.qwen/settings.json']!)).toEqual({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
      },
      mcpServers: {
        'demo-server': {
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'INSTRUCTION_TARGET_UNSUPPORTED',
    ]);
    expect(after).toEqual([]);
  });

  it('writes a remote server under httpUrl and uses ~/.qwen in user scope', async () => {
    const content = await demoContent();
    content.mcp = [{ name: 'remote', registry: false, transport: 'http', url: 'https://example.com/mcp' }];
    const res = ADAPTERS.qwen(content, { scope: 'user', packageSlug: 'demo-pack', legacySkillPaths: true });
    expect(res.files.map((f) => f.path)).toContain('.qwen/skills/hello-skill/SKILL.md');
    const mcp = res.merges.find((m) => m.kind === 'mcp')!;
    expect(mcp.path).toBe('.qwen/settings.json');
    expect(mcp.entries[0]!.value).toEqual({ httpUrl: 'https://example.com/mcp' });
  });
});

describe('adaptateur Qoder', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after } = await deployAndRemove('qoder');
    expect(deployed).toEqual([
      '.mcp.json',
      '.qoder/agents/reviewer.md',
      '.qoder/commands/summarize.md',
      '.qoder/rules/style.md',
      '.qoder/settings.json',
      '.qoder/skills/hello-skill/SKILL.md',
      '.qoder/skills/hello-skill/references/notes.md',
    ]);
    expect(splitFrontmatter(snapshot['.qoder/rules/style.md']!, 'r').frontmatter).toEqual({
      description: 'Style de code.',
      trigger: 'glob',
      glob: '**/*.ts',
    });
    expect(splitFrontmatter(snapshot['.qoder/commands/summarize.md']!, 'c').frontmatter).toEqual({
      description: 'Résume un fichier.',
    });
    expect(Object.keys(JSON.parse(snapshot['.qoder/settings.json']!).hooks)).toEqual(['PreToolUse', 'Stop']);
    expect(after).toEqual([]);
  });

  it('keeps MCP servers in ~/.qoder/settings.json in user scope', async () => {
    const { deployed, after } = await deployAndRemove('qoder', 'user');
    expect(deployed).not.toContain('.mcp.json');
    expect(deployed).toContain('.qoder/settings.json');
    expect(after).toEqual([]);
  });
});

describe('adaptateur CodeBuddy', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after } = await deployAndRemove('codebuddy');
    expect(deployed).toEqual([
      '.codebuddy/agents/reviewer.md',
      '.codebuddy/commands/summarize.md',
      '.codebuddy/rules/style.md',
      '.codebuddy/settings.json',
      '.codebuddy/skills/hello-skill/SKILL.md',
      '.codebuddy/skills/hello-skill/references/notes.md',
      '.mcp.json',
    ]);
    expect(splitFrontmatter(snapshot['.codebuddy/agents/reviewer.md']!, 'a').frontmatter).toEqual({
      name: 'reviewer',
      description: 'Relit le code.',
      tools: 'read, search',
    });
    expect(splitFrontmatter(snapshot['.codebuddy/rules/style.md']!, 'r').frontmatter).toEqual({
      alwaysApply: false,
      paths: ['**/*.ts'],
    });
    expect(splitFrontmatter(snapshot['.codebuddy/commands/summarize.md']!, 'c').frontmatter).toEqual({
      description: 'Résume un fichier.',
      'argument-hint': '<fichier>',
    });
    expect(after).toEqual([]);
  });

  it('writes MCP to ~/.codebuddy/.mcp.json in user scope', async () => {
    const { deployed, after } = await deployAndRemove('codebuddy', 'user');
    expect(deployed).toContain('.codebuddy/.mcp.json');
    expect(deployed).not.toContain('.mcp.json');
    expect(after).toEqual([]);
  });
});

describe('adaptateur Kimi Code', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('kimi');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.agents/skills/summarize/SKILL.md',
      '.kimi-code/agents/reviewer.md',
      '.kimi-code/mcp.json',
    ]);
    expect(JSON.parse(snapshot['.kimi-code/mcp.json']!)).toEqual({
      mcpServers: {
        'demo-server': {
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'INSTRUCTION_TARGET_UNSUPPORTED',
      'HOOK_PROJECT_SCOPE_UNSUPPORTED',
      'MCP_VARIABLES_NOT_EXPANDED',
    ]);
    expect(after).toEqual([]);
  });

  it('adds hooks as [[hooks]] tables of ~/.kimi-code/config.toml and keeps the user ones', async () => {
    const seed = {
      '.kimi-code/config.toml': 'default_model = "k3"\n\n[[hooks]]\nevent = "Stop"\ncommand = "echo perso"\n',
    };
    const { snapshot, after, root } = await deployAndRemove('kimi', 'user', seed);
    const config = parseToml(snapshot['.kimi-code/config.toml']!) as {
      default_model: string;
      hooks: unknown[];
    };
    expect(config.default_model).toBe('k3');
    expect(config.hooks).toEqual([
      { event: 'Stop', command: 'echo perso' },
      { event: 'PreToolUse', matcher: 'Bash', command: 'echo avant', timeout: 5 },
      { event: 'Stop', command: 'echo fin' },
    ]);
    expect(after).toEqual(['.kimi-code/config.toml']);
    expect(await readFile(path.join(root, '.kimi-code/config.toml'), 'utf8')).toBe(
      seed['.kimi-code/config.toml'],
    );
  });
});

describe('adaptateur TRAE', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('trae');
    expect(deployed).toEqual([
      '.trae/commands/summarize.md',
      '.trae/hooks.json',
      '.trae/mcp.json',
      '.trae/rules/style.md',
      '.trae/skills/hello-skill/SKILL.md',
      '.trae/skills/hello-skill/references/notes.md',
      '.trae/skills/reviewer/SKILL.md',
    ]);
    expect(splitFrontmatter(snapshot['.trae/rules/style.md']!, 'r').frontmatter).toEqual({
      description: 'Style de code.',
      globs: '**/*.ts',
      alwaysApply: false,
    });
    expect(splitFrontmatter(snapshot['.trae/commands/summarize.md']!, 'c').frontmatter).toEqual({
      name: 'summarize',
      description: 'Résume un fichier.',
    });
    expect(JSON.parse(snapshot['.trae/hooks.json']!)).toEqual({
      version: 1,
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual(['MCP_VARIABLES_NOT_EXPANDED', 'MCP_PROJECT_SWITCH']);
    expect(after).toEqual([]);
  });

  it('writes user rules without front matter and leaves user MCP servers to TRAE', async () => {
    const { deployed, snapshot, res, after } = await deployAndRemove('trae', 'user');
    expect(deployed).toContain('.trae/user_rules/style.md');
    expect(deployed).not.toContain('.trae/mcp.json');
    expect(snapshot['.trae/user_rules/style.md']).toBe('Utilise des noms explicites.\n');
    expect(res.diagnostics.map((d) => d.code)).toContain('MCP_USER_SCOPE_UNSUPPORTED');
    expect(after).toEqual([]);
  });
});

describe('adaptateur ZCode', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after } = await deployAndRemove('zcode');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.zcode/agents/reviewer.md',
      '.zcode/commands/summarize.md',
      '.zcode/config.json',
    ]);
    expect(JSON.parse(snapshot['.zcode/config.json']!)).toEqual({
      hooks: {
        events: {
          PreToolUse: [
            { matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeoutMs: 5000 }] },
          ],
          Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
        },
      },
      mcp: {
        servers: {
          'demo-server': {
            command: 'npx',
            args: ['-y', '@example/demo-mcp'],
            env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
          },
        },
      },
    });
    expect(after).toEqual([]);
  });

  it('uses ~/.zcode/cli/config.json and ~/.zcode/skills in user scope', async () => {
    const { deployed, after } = await deployAndRemove('zcode', 'user');
    expect(deployed).toContain('.zcode/cli/config.json');
    expect(deployed).toContain('.zcode/skills/hello-skill/SKILL.md');
    expect(after).toEqual([]);
  });
});

describe('adaptateur Junie', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('junie');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.junie/agents/reviewer.md',
      '.junie/commands/summarize.md',
      '.junie/mcp/mcp.json',
    ]);
    expect(JSON.parse(snapshot['.junie/mcp/mcp.json']!)).toEqual({
      mcpServers: {
        'demo-server': {
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(splitFrontmatter(snapshot['.junie/commands/summarize.md']!, 'c').frontmatter).toEqual({
      description: 'Résume un fichier.',
    });
    // The instruction of the fixture is limited to *.ts files: Junie applies its rules everywhere.
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'INSTRUCTION_SCOPE_UNSUPPORTED',
      'HOOK_PROJECT_SCOPE_UNSUPPORTED',
      'MCP_VARIABLES_NOT_EXPANDED',
    ]);
    expect(after).toEqual([]);
  });

  it('puts hooks in ~/.junie/config.json and skills in ~/.junie/skills in user scope', async () => {
    const { deployed, snapshot, after } = await deployAndRemove('junie', 'user');
    expect(deployed).toContain('.junie/skills/hello-skill/SKILL.md');
    expect(deployed).toContain('.junie/mcp/mcp.json');
    expect(JSON.parse(snapshot['.junie/config.json']!)).toEqual({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5 }] }],
        Stop: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
      },
    });
    expect(after).toEqual([]);
  });

  it('turns $ARGUMENTS into the free-text argument of Junie and writes unscoped rules', () => {
    const prim = (
      kind: 'prompt' | 'instruction',
      name: string,
      body: string,
      frontmatter: Record<string, unknown>,
    ) => ({
      kind,
      name,
      sourcePath: `${name}.md`,
      frontmatter,
      body,
      raw: Buffer.from(body),
    });
    const res = ADAPTERS.junie(
      {
        layout: 'apm_package',
        packageType: 'apm_package',
        name: 'demo',
        skills: [],
        agents: [],
        prompts: [prim('prompt', 'fix', 'Fix $ARGUMENTS now.\n', { description: 'Fix it.' })],
        instructions: [prim('instruction', 'naming', 'Use clear names.\n', {})],
        hooks: [],
        workflows: [],
        mcp: [],
        sourceFiles: [],
        diagnostics: [],
      },
      { scope: 'project', packageSlug: 'demo' },
    );
    const cmd = new TextDecoder().decode(res.files.find((f) => f.path === '.junie/commands/fix.md')!.bytes);
    expect(splitFrontmatter(cmd, 'c')).toMatchObject({
      frontmatter: { description: 'Fix it.', allowPromptArgument: true },
    });
    expect(cmd).toContain('Fix $prompt now.');
    expect(res.files.map((f) => f.path)).toContain('.junie/rules/naming.md');
  });
});

describe('adaptateur Gemini CLI', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('gemini');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.gemini/agents/reviewer.md',
      '.gemini/commands/summarize.toml',
      '.gemini/settings.json',
    ]);
    expect(parseToml(snapshot['.gemini/commands/summarize.toml']!)).toEqual({
      description: 'Résume un fichier.',
      prompt: 'Résume le fichier donné.\n',
    });
    expect(JSON.parse(snapshot['.gemini/settings.json']!)).toEqual({
      hooks: {
        BeforeTool: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5000 }] }],
        AfterAgent: [{ hooks: [{ type: 'command', command: 'echo fin' }] }],
      },
      mcpServers: {
        'demo-server': {
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'INSTRUCTION_TARGET_UNSUPPORTED',
    ]);
    expect(after).toEqual([]);
  });

  it('turns $ARGUMENTS into {{args}}', async () => {
    const content = await demoContent();
    content.prompts[0]!.body = 'Résume $ARGUMENTS.\n';
    const res = ADAPTERS.gemini(content, { scope: 'user', packageSlug: 'demo-pack' });
    const file = res.files.find((f) => f.path === '.gemini/commands/summarize.toml')!;
    expect(parseToml(file.bytes.toString('utf8'))).toMatchObject({ prompt: 'Résume {{args}}.\n' });
  });
});

describe('adaptateur Antigravity', () => {
  it('deploys then removes without leaving a trace', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('antigravity');
    expect(deployed).toEqual([
      '.agents/agents/reviewer.md',
      '.agents/hooks.json',
      '.agents/mcp_config.json',
      '.agents/rules/style.md',
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.agents/skills/summarize/SKILL.md',
    ]);
    expect(splitFrontmatter(snapshot['.agents/agents/reviewer.md']!, 'a').frontmatter).toEqual({
      name: 'reviewer',
      description: 'Relit le code.',
    });
    expect(splitFrontmatter(snapshot['.agents/rules/style.md']!, 'r').frontmatter).toEqual({
      trigger: 'glob',
      globs: '**/*.ts',
      description: 'Style de code.',
    });
    expect(JSON.parse(snapshot['.agents/hooks.json']!)).toEqual({
      'demo-pack-notify': {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo avant', timeout: 5 }] }],
        Stop: [{ type: 'command', command: 'echo fin' }],
      },
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'MCP_VARIABLES_NOT_EXPANDED',
    ]);
    expect(after).toEqual([]);
  });

  it('uses ~/.gemini/config and ~/.agents/skills in user scope, remote servers under serverUrl', async () => {
    const content = await demoContent();
    content.mcp = [{ name: 'remote', registry: false, transport: 'http', url: 'https://example.com/mcp' }];
    const res = ADAPTERS.antigravity(content, { scope: 'user', packageSlug: 'demo-pack' });
    expect(res.files.map((f) => f.path)).toContain('.gemini/config/agents/reviewer.md');
    expect(res.files.map((f) => f.path)).toContain('.agents/skills/hello-skill/SKILL.md');
    const mcp = res.merges.find((m) => m.kind === 'mcp')!;
    expect(mcp.path).toBe('.gemini/config/mcp_config.json');
    expect(mcp.entries[0]!.value).toEqual({ serverUrl: 'https://example.com/mcp' });
  });
});

describe('adaptateur Mistral Vibe', () => {
  it('deploys then removes without leaving a trace, and keeps the user configuration', async () => {
    const seed = { '.vibe/config.toml': 'active_model = "devstral"\n' };
    const { deployed, snapshot, after, res, root } = await deployAndRemove('mistral', 'project', seed);
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.agents/skills/summarize/SKILL.md',
      '.vibe/agents/reviewer.toml',
      '.vibe/config.toml',
      '.vibe/hooks.toml',
    ]);
    expect(parseToml(snapshot['.vibe/agents/reviewer.toml']!)).toEqual({
      agent_type: 'subagent',
      display_name: 'reviewer',
      description: 'Relit le code.',
      instructions: 'Tu relis le code avec soin.\n',
    });
    expect(parseToml(snapshot['.vibe/config.toml']!)).toEqual({
      active_model: 'devstral',
      mcp_servers: [
        {
          name: 'demo-server',
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@example/demo-mcp'],
          env: { DEMO_TOKEN: '${DEMO_TOKEN}' },
        },
      ],
    });
    expect(parseToml(snapshot['.vibe/hooks.toml']!)).toEqual({
      hooks: [
        { name: 'demo-pack-notify', type: 'pre_tool', match: 'Bash', command: 'echo avant', timeout: 5 },
        { name: 'demo-pack-notify', type: 'post_agent', command: 'echo fin' },
      ],
    });
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'AGENT_CAPABILITY_NOT_PRESERVED',
      'INSTRUCTION_TARGET_UNSUPPORTED',
      'MCP_VARIABLES_NOT_EXPANDED',
    ]);
    expect(after).toEqual(['.vibe/config.toml']);
    expect(await readFile(path.join(root, '.vibe/config.toml'), 'utf8')).toBe(seed['.vibe/config.toml']);
  });

  it('writes a remote server with its headers as static authentication', async () => {
    const content = await demoContent();
    content.mcp = [
      {
        name: 'remote',
        registry: false,
        transport: 'http',
        url: 'https://example.com/mcp',
        headers: { 'X-Client': 'vibe' },
      },
    ];
    const res = ADAPTERS.mistral(content, { scope: 'user', packageSlug: 'demo-pack' });
    expect(res.merges.find((m) => m.kind === 'mcp')!.entries[0]!.value).toEqual({
      name: 'remote',
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
      auth: { type: 'static', headers: { 'X-Client': 'vibe' } },
    });
  });
});

describe('adaptateur DeepSeek Harness', () => {
  it('deploys the skills, the agents and commands as skills, and reports the rest', async () => {
    const { deployed, snapshot, after, res } = await deployAndRemove('deepseek');
    expect(deployed).toEqual([
      '.agents/skills/hello-skill/SKILL.md',
      '.agents/skills/hello-skill/references/notes.md',
      '.agents/skills/reviewer/SKILL.md',
      '.agents/skills/summarize/SKILL.md',
    ]);
    const agent = splitFrontmatter(snapshot['.agents/skills/reviewer/SKILL.md']!, 'a');
    expect(agent.frontmatter).toEqual({ name: 'reviewer', description: 'Relit le code.' });
    expect(agent.body).toContain('Use this skill as the agent "reviewer"');
    expect(agent.body).toContain('Tu relis le code avec soin.');
    expect(res.diagnostics.map((d) => d.code)).toEqual([
      'INSTRUCTION_TARGET_UNSUPPORTED',
      'HOOK_TARGET_UNSUPPORTED',
      'MCP_TARGET_UNSUPPORTED',
    ]);
    expect(after).toEqual([]);
  });
});

describe('the other assistants (agent-skills)', () => {
  it('gives the shared folder what DeepSeek Harness gets, and reports the rest', async () => {
    const other = await deployAndRemove('agent-skills');
    expect(other.deployed).toEqual((await deployAndRemove('deepseek')).deployed);
    expect(other.res.diagnostics.map((d) => d.code)).toEqual([
      'INSTRUCTION_TARGET_UNSUPPORTED',
      'HOOK_TARGET_UNSUPPORTED',
      'MCP_TARGET_UNSUPPORTED',
    ]);
    expect(other.after).toEqual([]);
  });

  it('is recognized only when no other assistant is', async () => {
    const root = await tmpDir();
    expect(detectTargets(root, 'project')).toEqual([]);
    await mkdir(path.join(root, '.kiro'));
    expect(detectTargets(root, 'project')).toEqual(['agent-skills']);
    await mkdir(path.join(root, '.claude'));
    expect(detectTargets(root, 'project')).toEqual(['claude']);

    const home = await tmpDir();
    await mkdir(path.join(home, '.codeium/windsurf'), { recursive: true });
    expect(detectTargets(home, 'user')).toEqual(['agent-skills']);
  });
});

describe('multi-target deployment', () => {
  it('shares a single copy of the skills between Codex, Copilot and Cursor', async () => {
    const root = await tmpDir();
    const content = await demoContent();
    const ops: PackageOps = { identity: 'id', name: 'demo-pack', files: [], merges: [] };
    for (const t of ['claude', 'codex', 'copilot', 'cursor'] as Target[]) {
      const r = ADAPTERS[t](content, { scope: 'project', packageSlug: 'demo-pack' });
      ops.files.push(...r.files);
      ops.merges.push(...r.merges);
    }
    const prepared = await prepareDeploy(root, [ops], []);
    const shared = prepared.plan.files.find((f) => f.path === '.agents/skills/hello-skill/SKILL.md')!;
    expect(shared.targets.sort()).toEqual(['codex', 'copilot', 'cursor']);
    await applyDeploy(prepared);
    const record = prepared.records.get('id')!;
    await applyDeploy(
      await prepareDeploy(root, [], [{ identity: 'id', files: record.files, merged: record.merged }]),
    );
    expect(await listTree(root)).toEqual([]);
  });

  it('refuses any path that would leave the root or go through a link', async () => {
    const root = await tmpDir();
    const outside = await tmpDir();
    const bad = (p: string): PackageOps => ({
      identity: 'id',
      name: 'x',
      files: [{ path: p, bytes: Buffer.from('x'), primitive: 'skill', target: 'claude' }],
      merges: [],
    });
    await expect(prepareDeploy(root, [bad('../evil.md')], [])).rejects.toThrowError(/refused/);
    await expect(prepareDeploy(root, [bad('/etc/evil')], [])).rejects.toThrowError(/refused/);
    await symlink(outside, path.join(root, '.claude'));
    await expect(prepareDeploy(root, [bad('.claude/agents/x.md')], [])).rejects.toThrowError(/symbolic link/);
  });

  it('shares a command turned into a skill between Codex, Antigravity and Mistral Vibe', async () => {
    const root = await tmpDir();
    const content = await demoContent();
    const ops: PackageOps = { identity: 'id', name: 'demo-pack', files: [], merges: [] };
    for (const t of ['codex', 'antigravity', 'mistral'] as Target[]) {
      const r = ADAPTERS[t](content, { scope: 'project', packageSlug: 'demo-pack' });
      ops.files.push(...r.files);
      ops.merges.push(...r.merges);
    }
    const prepared = await prepareDeploy(root, [ops], []);
    expect(prepared.plan.conflicts).toEqual([]);
    const shared = prepared.plan.files.find((f) => f.path === '.agents/skills/summarize/SKILL.md')!;
    expect(shared.targets.sort()).toEqual(['antigravity', 'codex', 'mistral']);
  });

  it('shares the .mcp.json entry between Claude Code, Copilot, Qoder and CodeBuddy', async () => {
    const root = await tmpDir();
    const content = await demoContent();
    const ops: PackageOps = { identity: 'id', name: 'demo-pack', files: [], merges: [] };
    for (const t of ['claude', 'copilot', 'qoder', 'codebuddy'] as Target[]) {
      const r = ADAPTERS[t](content, { scope: 'project', packageSlug: 'demo-pack' });
      ops.files.push(...r.files);
      ops.merges.push(...r.merges);
    }
    const prepared = await prepareDeploy(root, [ops], []);
    expect(prepared.plan.conflicts).toEqual([]);
    await applyDeploy(prepared);
    const mcp = JSON.parse(await readFile(path.join(root, '.mcp.json'), 'utf8'));
    expect(Object.keys(mcp.mcpServers)).toEqual(['demo-server']);
    const record = prepared.records.get('id')!;
    await applyDeploy(
      await prepareDeploy(root, [], [{ identity: 'id', files: record.files, merged: record.merged }]),
    );
    expect(await listTree(root)).toEqual([]);
  });

  it('detects the tools present in a project', async () => {
    const root = await tmpDir();
    expect(detectTargets(root, 'project')).toEqual([]);
    await writeTree(root, {
      'CLAUDE.md': 'x',
      '.cursor/rules/a.mdc': 'x',
      '.github/copilot-instructions.md': 'x',
    });
    expect(detectTargets(root, 'project')).toEqual(['claude', 'copilot', 'cursor']);
    await writeTree(root, { 'QWEN.md': 'x', '.kimi-code/mcp.json': '{}', '.trae/rules/a.md': 'x' });
    expect(detectTargets(root, 'project')).toEqual(['claude', 'copilot', 'cursor', 'kimi', 'qwen', 'trae']);
  });
});
