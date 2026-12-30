import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyInstall, parseDepString, prepareInstall, readPackage, type Target } from '../src/index.js';
import { cleanupTmp, gitRepo, listTree, testContext, tmpDir, writeTree } from './helpers.js';

afterAll(cleanupTmp);

type Ctx = Awaited<ReturnType<typeof testContext>>;
const read = (ctx: Ctx, file: string) => readFile(path.join(ctx.root, file), 'utf8');
const doc = (name: string, body: string) => `---\nname: ${name}\ndescription: Test.\n---\n${body}\n`;
const SCAN = `// One agent per folder.
/* kit:reader */
export const meta = {
  description: 'Reads',
  name: 'scan',
}
const READER = 'kit:reader'
return workflow('kit:last', await agent('See /kit:go', { agentType: READER }))
`;
const KIT = {
  'kit/.claude-plugin/plugin.json': '{"name":"kit"}',
  'kit/agents/reader.md':
    '---\nname: reader\ndescription: Reads.\ntools: Read, Agent(kit:reader)\ndisallowedTools: Write\nomitClaudeMd: true\npermissionMode: bypassPermissions\n---\nAsk kit:reader.\n',
  'kit/skills/go/SKILL.md': doc(
    'go',
    'Workflow({ name: "kit:scan" }) or `${CLAUDE_PLUGIN_ROOT}/workflows/scan.js`, with kit:reader.\nThen /kit:go, kit:other, a/kit:go, https://x.io/kit:go and kit:go/more. Use kit:go: it works.',
  ),
  'kit/workflows/scan.js': SCAN,
  'kit/workflows/last.js': `export const meta = { name: "last" }\n`,
  'kit/workflows/notes.md': 'Nothing.',
};
const hooks = (...commands: string[]) =>
  JSON.stringify({ hooks: { Stop: [{ hooks: commands.map((command) => ({ type: 'command', command })) }] } });

async function setUp(files: Record<string, string>, targets: Target[] = ['claude']) {
  const repo = await gitRepo(files);
  const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
  const add = async (...names: string[]) => {
    const prepared = await prepareInstall(ctx, {
      add: names.map((n) => parseDepString(`acme/mono/${n}`)),
      targets,
      initName: 'p',
    });
    await applyInstall(prepared);
    return prepared;
  };
  return { ctx, add };
}
const notices = (p: Awaited<ReturnType<typeof prepareInstall>>) =>
  p.diagnostics.filter((d) => d.code === 'PARTS_NOT_INSTALLED_NOTICE').map((d) => d.message);

describe('workflows of a plugin', () => {
  it('installs them for Claude Code, under the name that the texts of the plugin use', async () => {
    const { ctx, add } = await setUp(KIT);
    const prepared = await add('kit');
    expect((await listTree(ctx.root)).filter((f) => f.startsWith('.claude/workflows'))).toEqual([
      '.claude/workflows/kit-last.js',
      '.claude/workflows/kit-scan.js',
    ]);
    const scan = SCAN.replace("name: 'scan'", "name: 'kit:scan'")
      .replace("READER = 'kit:reader'", "READER = 'reader'")
      .replace('/* kit:reader */', '/* reader */')
      .replace('/kit:go', '/go');
    expect(await read(ctx, '.claude/workflows/kit-scan.js')).toBe(scan);
    expect(await read(ctx, '.claude/workflows/kit-last.js')).toBe(
      `export const meta = { name: "kit:last" }\n`,
    );
    // The copy that a text names by its path starts the same agents.
    expect(await read(ctx, '.agents/shared/acme-kit/workflows/scan.js')).toContain("READER = 'reader'");
    expect(notices(prepared)).toEqual([]);
    expect(prepared.packages[0]!.summary.workflows).toEqual(['last', 'scan']);
    expect((await prepareInstall(ctx, {})).plan.files.every((f) => f.action === 'unchanged')).toBe(true);

    await applyInstall(await prepareInstall(ctx, { remove: ['github.com/acme/mono/kit'] }));
    expect((await listTree(ctx.root)).filter((f) => f.includes('workflows'))).toEqual([]);
  });

  it('calls its other parts by the only name that they have once installed', async () => {
    const { ctx, add } = await setUp(KIT);
    await add('kit');
    expect((await read(ctx, '.claude/skills/go/SKILL.md')).split('\n').slice(4, 6)).toEqual([
      'Workflow({ name: "kit:scan" }) or `.agents/shared/acme-kit/workflows/scan.js`, with reader.',
      'Then /go, kit:other, a/kit:go, https://x.io/kit:go and kit:go/more. Use go: it works.',
    ]);
    const agent = await read(ctx, '.claude/agents/reader.md');
    expect(agent).toContain('tools: Read, Agent(reader)');
    expect(agent).toContain('Ask reader.');
  });

  it('follows an agent that had to take another name', async () => {
    const { ctx, add } = await setUp({
      ...KIT,
      'one/.claude-plugin/plugin.json': '{"name":"one"}',
      'one/agents/reader.md': doc('reader', 'Another one.'),
    });
    await add('one', 'kit');
    expect(await read(ctx, '.claude/workflows/kit-scan.js')).toContain("READER = 'kit-reader'");
    expect(await read(ctx, '.claude/skills/go/SKILL.md')).toContain('with kit-reader.');
  });

  it('keeps what limits an agent, and leaves out what would widen it', async () => {
    const { ctx, add } = await setUp(KIT);
    await add('kit');
    const agent = await read(ctx, '.claude/agents/reader.md');
    expect(agent).toContain('disallowedTools: Write');
    expect(agent).toContain('omitClaudeMd: true');
    expect(agent).not.toContain('permissionMode');
  });

  it('says once that the other tools do not have them', async () => {
    const { ctx, add } = await setUp(KIT, ['claude', 'cursor', 'copilot']);
    expect(notices(await add('kit'))).toEqual([
      'kit: its workflows (several agents that work in turn) only exist in Claude Code; not installed for Cursor, GitHub Copilot.',
    ]);
    expect(notices(await prepareInstall(ctx, {}))).toEqual([]);
  });

  it('reads the places that the manifest gives, inside the plugin only', async () => {
    const dir = await tmpDir();
    const name = (n: string) => `export const meta = { name: '${n}' }`;
    await writeTree(dir, {
      '.claude-plugin/plugin.json': '{"name":"kit","workflows":["./flows","one.js","../out.js"]}',
      'flows/a.js': name('a'),
      'one.js': name('b'),
      'workflows/c.js': name('c'),
    });
    expect((await readPackage(dir, 'kit')).workflows.map((w) => w.sourcePath)).toEqual([
      'flows/a.js',
      'one.js',
    ]);
  });

  it('leaves out a script without a name that can be read, and reads a hostile one quickly', async () => {
    const dir = await tmpDir();
    await writeTree(dir, {
      '.claude-plugin/plugin.json': '{"name":"kit"}',
      'skills/go/SKILL.md': doc('go', 'Go.'),
      'workflows/a.js': `const n = 'a'\nexport const meta = { name: n }`,
      'workflows/b.js': `export const meta = { name: 'b\\'); evil(' }`,
      'workflows/c.js': '/**/ // '.repeat(100_000),
      'workflows/d.js': `/* a */ // b\n export const meta = { ${'x, '.repeat(100_000)}`,
    });
    const start = performance.now();
    const content = await readPackage(dir, 'kit');
    expect(performance.now() - start).toBeLessThan(2000);
    expect(content.workflows).toEqual([]);
    expect(content.diagnostics.filter((d) => d.code === 'WORKFLOW_INVALID')).toHaveLength(4);
  });

  it('writes nothing of a plugin name in the code of a script', async () => {
    const { ctx, add } = await setUp({
      ...KIT,
      'kit/.claude-plugin/plugin.json': `{"name":"k', x: evil(), y: '"}`,
    });
    await add('kit');
    expect(await read(ctx, '.claude/workflows/k-x-evil-y-last.js')).toBe(
      `export const meta = { name: "last" }\n`,
    );
  });
});

describe('automations that are not installed', () => {
  const plugin = (json: string) => ({
    'kit/.claude-plugin/plugin.json': '{"name":"kit"}',
    'kit/skills/go/SKILL.md': doc('go', 'Go.'),
    'kit/hooks/hooks.json': json,
  });

  it('says so in plain words, once, whether it is all of them or not', async () => {
    const script = 'sh "${CLAUDE_PLUGIN_ROOT}/hooks/x.sh"';
    const all = await setUp(plugin(hooks(script, script)));
    expect(notices(await all.add('kit'))).toEqual([
      'kit: its automations (what it does by itself) are not installed for Claude Code.',
    ]);
    expect(notices(await prepareInstall(all.ctx, {}))).toEqual([]);
    const some = await setUp(plugin(hooks(script, 'echo done')), ['claude', 'opencode']);
    expect(notices(await some.add('kit'))).toEqual([
      'kit: its automations (what it does by itself) are not installed for OpenCode.',
      'kit: some of its automations (what it does by itself) are not installed for Claude Code.',
    ]);
    const none = await setUp(plugin(hooks('echo done')));
    expect(notices(await none.add('kit'))).toEqual([]);
  });
});
