import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { applyInstall, listSkills, parseDepString, prepareInstall } from '../src/index.js';
import { cleanupTmp, commit, gitRepo, listTree, testContext } from './helpers.js';

afterAll(cleanupTmp);

type Ctx = Awaited<ReturnType<typeof testContext>>;
const install = async (ctx: Ctx, req: Parameters<typeof prepareInstall>[1]) => {
  const prepared = await prepareInstall(ctx, req);
  await applyInstall(prepared);
  return prepared;
};
const read = (ctx: Ctx, file: string) => readFile(path.join(ctx.root, file), 'utf8');
const notes = (p: Awaited<ReturnType<typeof prepareInstall>>) =>
  p.diagnostics.filter((d) => d.code === 'RENAMED_NOTICE').map((d) => d.message);
const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Test.\n---\n${body}\n`;

/** A plugin with a skill `setup`, as every plugin of a family has. */
const plugin = (name: string, more: Record<string, string> = {}) => ({
  [`${name}/.claude-plugin/plugin.json`]: JSON.stringify({ name }),
  [`${name}/skills/setup/SKILL.md`]: skill('setup', `Sets ${name} up.`),
  ...Object.fromEntries(Object.entries(more).map(([file, text]) => [`${name}/${file}`, text])),
});
const TEXT = [
  'Run /setup, `/setup`, /one:setup or `/two:setup --redo` first.',
  'The setup of a table is not one; nor are /setup/other, my-setup and https://x.io/skills/setup.',
  'See [it](../setup/SKILL.md), ../../elsewhere/setup/a.md and the setup skill.',
].join('\n');

async function family(more: Record<string, string> = {}, targets = ['claude']) {
  const repo = await gitRepo({ ...plugin('one'), ...plugin('two', more) });
  const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
  const add = (...names: string[]) =>
    install(ctx, {
      add: names.map((n) => parseDepString(`acme/mono/${n}`)),
      targets: targets as never,
      initName: 'p',
    });
  return { repo, ctx, add };
}

describe('two packages with something of the same name', () => {
  it('installs both, the second one under another name, and says so', async () => {
    const { ctx, add } = await family({ 'skills/go/SKILL.md': skill('go', TEXT) });
    const prepared = await add('one', 'two');
    expect(await read(ctx, '.claude/skills/setup/SKILL.md')).toBe(skill('setup', 'Sets one up.'));
    expect(await read(ctx, '.claude/skills/two-setup/SKILL.md')).toBe(skill('two-setup', 'Sets two up.'));
    expect(notes(prepared)).toEqual([
      'Some names were already taken, so others are used: setup → two-setup.',
    ]);
    expect(prepared.packages[1]!.summary.skills.map((s) => s.name)).toEqual(['go', 'two-setup']);
  });

  it('writes the new name in its texts, where they mean the skill', async () => {
    const { ctx, add } = await family({ 'skills/go/SKILL.md': skill('go', TEXT) });
    await add('one', 'two');
    expect((await read(ctx, '.claude/skills/go/SKILL.md')).split('\n').slice(4)).toEqual([
      'Run /two-setup, `/two-setup`, /one:setup or `/two-setup --redo` first.',
      'The setup of a table is not one; nor are /setup/other, my-setup and https://x.io/skills/setup.',
      'See [it](../two-setup/SKILL.md), ../../elsewhere/setup/a.md and the two-setup skill.',
      '',
    ]);
  });

  it('gives it one name for all its tools, commands included', async () => {
    const repo = await gitRepo({
      ...plugin('one'),
      'two/.claude-plugin/plugin.json': '{"name":"two"}',
      'two/commands/setup.md': '---\ndescription: Set up.\n---\nThen /setup again.\n',
    });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, {
      add: ['one', 'two'].map((n) => parseDepString(`acme/mono/${n}`)),
      targets: ['claude', 'codex', 'cursor'],
      initName: 'p',
    });
    const files = await listTree(ctx.root);
    // Codex has no commands: they become skills, in the folder that the first package uses.
    expect(files).toContain('.agents/skills/two-setup/SKILL.md');
    expect(files).toContain('.claude/commands/two-setup.md');
    expect(files).toContain('.cursor/commands/two-setup.md');
    expect(files.filter((f) => /commands\/setup/.test(f))).toEqual([]);
    const codex = await read(ctx, '.agents/skills/two-setup/SKILL.md');
    expect(codex).toMatch(/^name: two-setup$/m);
    expect(codex).toContain('Then /two-setup again.');
  });

  it('renames agents and rules too', async () => {
    const more = (n: string) => ({
      '.apm/agents/helper.agent.md': `---\nname: helper\ndescription: "Helps."\n---\nOf ${n}, with @helper.`,
      '.apm/instructions/style.instructions.md': `---\napplyTo: "**"\n---\nStyle of ${n}.`,
    });
    const repo = await gitRepo({ ...plugin('one', more('one')), ...plugin('two', more('two')) });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    const add = ['one', 'two'].map((n) => parseDepString(`acme/mono/${n}`));
    await install(ctx, { add, targets: ['claude', 'copilot'], initName: 'p' });
    for (const file of ['.claude/agents/two-helper.md', '.github/agents/two-helper.agent.md']) {
      expect(await read(ctx, file)).toMatch(/^name: two-helper$/m);
      expect(await read(ctx, file)).toContain('Of two, with @two-helper.');
    }
    expect(await read(ctx, '.claude/agents/helper.md')).toContain('Of one, with @helper.');
    expect(await read(ctx, '.claude/rules/two-style.md')).toContain('Style of two.');
  });

  it('shares what is the same in both', async () => {
    const same = { 'skills/setup/SKILL.md': skill('setup', 'Same.') };
    const repo = await gitRepo({ ...plugin('one', same), ...plugin('two', same) });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    const add = ['one', 'two'].map((n) => parseDepString(`acme/mono/${n}`));
    expect(notes(await install(ctx, { add, targets: ['claude'], initName: 'p' }))).toEqual([]);
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.claude/skills/setup/SKILL.md',
    ]);
  });

  it('never renames what is installed already, whatever the order', async () => {
    const { ctx, add } = await family();
    await add('two');
    const prepared = await add('one');
    expect(await read(ctx, '.claude/skills/setup/SKILL.md')).toContain('Sets two up.');
    expect(await read(ctx, '.claude/skills/one-setup/SKILL.md')).toContain('Sets one up.');
    expect(notes(prepared)).toHaveLength(1);
  });

  it('keeps the name afterwards: nothing to do, an update, another computer, the first one removed', async () => {
    const { repo, ctx, add } = await family();
    await add('one', 'two');
    const again = await prepareInstall(ctx, {});
    expect(again.plan.files.every((f) => f.action === 'unchanged')).toBe(true);
    expect(notes(again)).toEqual([]);

    const other = await testContext({ 'github.com/acme/mono': repo.dir });
    await writeFile(other.manifestPath, await read(ctx, 'apm.yml'));
    await writeFile(other.lockPath, await read(ctx, 'apm.lock.yaml'));
    await install(other, { frozen: true });
    expect(await listTree(other.root)).toEqual(await listTree(ctx.root));

    await commit(repo.dir, { 'two/skills/setup/SKILL.md': skill('setup', 'New.') });
    const updated = await install(ctx, { update: 'all' });
    expect(await read(ctx, '.claude/skills/two-setup/SKILL.md')).toBe(skill('two-setup', 'New.'));

    await install(ctx, { remove: [updated.packages[0]!.identity] });
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.claude/skills/two-setup/SKILL.md',
    ]);
    expect((await listSkills(ctx)).map((s) => s.name)).toEqual(['two-setup']);
  });

  it('takes only the names that ahub gives from a lockfile', async () => {
    const { ctx, add } = await family();
    await add('one', 'two');
    const written = await read(ctx, 'apm.lock.yaml');
    for (const name of ['../../../x', 'one-setup', '[]']) {
      const lock = written.replace('setup: two-setup', `setup: ${name}`);
      expect(lock).toContain(`setup: ${name}`);
      await writeFile(ctx.lockPath, lock);
      const { plan } = await prepareInstall(ctx, {});
      expect(plan.files.map((f) => f.path).filter((f) => f.endsWith('SKILL.md'))).toEqual([
        '.claude/skills/setup/SKILL.md',
        '.claude/skills/two-setup/SKILL.md',
      ]);
    }
  });

  it('renames only one when each has the name for another tool', async () => {
    const repo = await gitRepo({ ...plugin('one'), ...plugin('two') });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    const [one, two] = ['one', 'two'].map((n) => parseDepString(`acme/mono/${n}`)) as [never, never];
    await install(ctx, { add: [one], targets: ['claude'], initName: 'p' });
    await install(ctx, { add: [two], targets: ['codex'] });
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.agents/skills/setup/SKILL.md',
      '.claude/skills/setup/SKILL.md',
    ]);
    await install(ctx, { add: [one, two], targets: ['claude', 'codex'] });
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.agents/skills/setup/SKILL.md',
      '.agents/skills/two-setup/SKILL.md',
      '.claude/skills/setup/SKILL.md',
      '.claude/skills/two-setup/SKILL.md',
    ]);
  });

  it('says it once, with a few names, for a whole family', async () => {
    const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'];
    const repo = await gitRepo(Object.assign({}, ...names.map((n) => plugin(n))));
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    const add = names.map((n) => parseDepString(`acme/mono/${n}`));
    const [note, ...others] = notes(await install(ctx, { add, targets: ['claude'], initName: 'p' }));
    expect(others).toEqual([]);
    expect(note).toContain('setup → six-setup, and 3 more.');
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('-setup/SKILL.md'))).toHaveLength(8);
  });

  it('tells apart two packages of the same name, and never takes a name of the package', async () => {
    const own = { 'skills/kit-setup/SKILL.md': skill('kit-setup', 'Another.') };
    const a = await gitRepo(plugin('kit'));
    const b = await gitRepo(plugin('kit', { ...own, 'skills/setup/SKILL.md': skill('setup', 'Of b.') }));
    const ctx = await testContext({ 'github.com/acme/mono': a.dir, 'github.com/beta/mono': b.dir });
    const add = ['acme', 'beta'].map((n) => parseDepString(`${n}/mono/kit`));
    await install(ctx, { add, targets: ['claude'], initName: 'p' });
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.claude/skills/beta-kit-setup/SKILL.md',
      '.claude/skills/kit-setup/SKILL.md',
      '.claude/skills/setup/SKILL.md',
    ]);
  });

  it('still installs only the chosen skills', async () => {
    const { ctx } = await family({ 'skills/go/SKILL.md': skill('go', 'Go.') });
    await writeFile(
      ctx.manifestPath,
      'name: p\nversion: 1.0.0\ntargets: [claude]\ndependencies:\n  apm:\n    - acme/mono/one\n    - git: https://github.com/acme/mono\n      path: two\n      skills: [setup]\n',
    );
    await install(ctx, {});
    expect((await listTree(ctx.root)).filter((f) => f.endsWith('SKILL.md'))).toEqual([
      '.claude/skills/setup/SKILL.md',
      '.claude/skills/two-setup/SKILL.md',
    ]);
  });
});
