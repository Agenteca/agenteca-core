import { readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyInstall,
  parseDepString,
  prepareInstall,
  readPackage,
  SUPPORTED_TARGETS,
} from '../src/index.js';
import { cleanupTmp, commit, gitRepo, listTree, testContext, tmpDir, writeTree } from './helpers.js';

afterAll(cleanupTmp);

const skill = (name: string, body: string) => `---\nname: ${name}\ndescription: Test.\n---\n${body}\n`;
type Ctx = Awaited<ReturnType<typeof testContext>>;
const install = async (ctx: Ctx, req: Parameters<typeof prepareInstall>[1]) => {
  const prepared = await prepareInstall(ctx, req);
  await applyInstall(prepared);
  return prepared;
};
const read = (ctx: Ctx, file: string) => readFile(path.join(ctx.root, file), 'utf8');

const PLUGIN = {
  LICENSE: 'Free',
  'kit/.claude-plugin/plugin.json': '{"name":"kit"}',
  'kit/CONNECTORS.md': 'See `shared/tone.md`.',
  'kit/shared/tone.md': 'Tone. See [money](../shared/money.md) and [one](../skills/one/notes.md).',
  'kit/shared/money.md': 'Money.',
  'kit/scripts/report.py': 'import helpers\nopen("page.html")\n',
  'kit/scripts/helpers.py': 'x = 1\n',
  'kit/scripts/other.py': 'y = 1\n',
  'kit/assets/page.html': '<p>',
  'kit/README.md': 'Not named.',
  'kit/skills/one/SKILL.md': skill('one', 'Read [the list](../../CONNECTORS.md#top), then ../two/SKILL.md.'),
  'kit/skills/one/notes.md': 'As in `../../shared/tone.md`. See ./SKILL.md and ../../nowhere.md.',
  'kit/skills/two/SKILL.md': skill('two', 'Nothing.'),
  'kit/commands/go.md':
    'Run `python3 "${CLAUDE_PLUGIN_ROOT}/scripts/report.py"` with $CLAUDE_PLUGIN_ROOT/skills/one/notes.md.',
};
const SHARED = '.agents/shared/acme-kit';

describe('files that the texts of a package name', () => {
  it('installs them once, and the texts name them there', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, {
      add: [parseDepString('acme/mono/kit')],
      targets: ['claude', 'cursor'],
      initName: 'p',
    });

    expect((await listTree(ctx.root)).filter((f) => f.startsWith('.agents/shared/'))).toEqual(
      [
        'CONNECTORS.md',
        'LICENSE',
        'assets/page.html',
        'scripts/helpers.py',
        'scripts/report.py',
        'shared/money.md',
        'shared/tone.md',
      ].map((f) => `${SHARED}/${f}`),
    );
    expect(await read(ctx, '.claude/skills/one/SKILL.md')).toContain(
      `[the list](../../../${SHARED}/CONNECTORS.md#top), then ../two/SKILL.md.`,
    );
    expect(await read(ctx, '.claude/skills/one/notes.md')).toBe(
      `As in \`../../../${SHARED}/shared/tone.md\`. See ./SKILL.md and ../../nowhere.md.`,
    );
    expect(await read(ctx, '.claude/commands/go.md')).toContain(
      `python3 "${SHARED}/scripts/report.py"\` with .claude/skills/one/notes.md.`,
    );
    expect(await read(ctx, '.cursor/commands/go.md')).toContain(' with .agents/skills/one/notes.md.');
    // A shared file is the same for every tool; what it names in a skill is that of the first one.
    expect(await read(ctx, `${SHARED}/shared/tone.md`)).toBe(
      'Tone. See [money](money.md) and [one](../../../../.claude/skills/one/notes.md).',
    );
  });

  it('keeps nothing to do afterwards, updates them and removes them', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    const before = await listTree(ctx.root);
    const { packages } = await install(ctx, {
      add: [parseDepString('acme/mono/kit')],
      targets: ['claude'],
      initName: 'p',
    });
    expect((await prepareInstall(ctx, {})).plan.files.every((f) => f.action === 'unchanged')).toBe(true);
    await commit(repo.dir, { 'kit/shared/money.md': 'More money.' });
    await install(ctx, { update: 'all' });
    expect(await read(ctx, `${SHARED}/shared/money.md`)).toBe('More money.');

    // A file edited by hand is never overwritten without agreement: a skill may keep notes in it.
    await writeFile(path.join(ctx.root, SHARED, 'shared/tone.md'), 'Mine');
    expect((await prepareInstall(ctx, {})).plan.conflicts.map((c) => c.path)).toEqual([
      `${SHARED}/shared/tone.md`,
    ]);
    await applyInstall(await prepareInstall(ctx, { remove: [packages[0]!.identity] }), { overwrite: 'all' });
    expect((await listTree(ctx.root)).filter((f) => !/^apm\./.test(f))).toEqual(before);
  });

  it('names them from the home folder for the user', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = { ...(await testContext({ 'github.com/acme/mono': repo.dir })), scope: 'user' as const };
    await install(ctx, { add: [parseDepString('acme/mono/kit')], targets: ['claude'], initName: 'p' });
    expect(await read(ctx, '.claude/commands/go.md')).toContain(`"$HOME/${SHARED}/scripts/report.py"`);
  });

  it('keeps them when apm took the package over as a plugin, and left the skills there', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, { add: [parseDepString('acme/mono/kit')], targets: ['claude'], initName: 'p' });
    // What apm 1.0.1 leaves: no claim on the skills, one on the shared files, and its own fields.
    const lines = (await read(ctx, 'apm.lock.yaml')).split('\n').filter((l) => !l.includes(' .claude/'));
    const at = lines.findIndex((l) => l.includes('package_type:'));
    lines.splice(at, 0, '    native_plugin: { name: kit }', '    native_declared: [claude]');
    await writeFile(ctx.lockPath, ['apm_version: 1.0.1', ...lines].join('\n'));
    await install(ctx, {});
    expect(await read(ctx, `${SHARED}/CONNECTORS.md`)).toContain('tone.md');
    expect(await read(ctx, 'apm.lock.yaml')).toContain(`${SHARED}/CONNECTORS.md`);
  });

  it('brings only what the chosen skills name', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await writeFile(
      ctx.manifestPath,
      'name: p\nversion: 1.0.0\ntargets: [claude]\ndependencies:\n  apm:\n    - git: https://github.com/acme/mono\n      path: kit\n      skills: [two]\n',
    );
    await install(ctx, {});
    const files = (await listTree(ctx.root)).filter((f) => f.startsWith(SHARED));
    expect(files).not.toContain(`${SHARED}/CONNECTORS.md`);
    expect(files).toContain(`${SHARED}/scripts/report.py`);
  });

  it('writes the paths in the files of every tool', async () => {
    const repo = await gitRepo({
      ...PLUGIN,
      'kit/agents/helper.md': '---\nname: helper\ndescription: "Test."\n---\nRead ../shared/money.md.',
    });
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, {
      add: [parseDepString('acme/mono/kit')],
      targets: [...SUPPORTED_TARGETS],
      initName: 'p',
    });
    for (const file of await listTree(ctx.root)) {
      const text = await read(ctx, file);
      expect(text, file).not.toMatch(/ahub-reference/);
      if (/commands|prompts|helper/.test(file) && !file.startsWith(SHARED))
        expect(text, file).toContain('shared/acme-kit/');
    }
  });

  it('brings them for a tool that reads its skills beside them', async () => {
    const repo = await gitRepo(PLUGIN);
    const ctx = await testContext({ 'github.com/acme/mono': repo.dir });
    await install(ctx, { add: [parseDepString('acme/mono/kit')], targets: ['codex'], initName: 'p' });
    expect(await read(ctx, '.agents/skills/one/SKILL.md')).toContain(
      '](../../shared/acme-kit/CONNECTORS.md#top)',
    );
    expect(await read(ctx, `${SHARED}/CONNECTORS.md`)).toBe('See `shared/tone.md`.');
  });

  it('never leaves the package, nor follows a link', async () => {
    const dir = path.join(await tmpDir(), 'kit');
    await writeTree(dir, {
      '../secret.md': 'secret',
      'skills/one/SKILL.md': skill(
        'one',
        '../../../secret.md ../../linked.md ../../dir/a.md ../../.git/config',
      ),
      '.git/config': 'x',
    });
    await symlink('../secret.md', path.join(dir, 'linked.md'));
    await symlink('..', path.join(dir, 'dir'));
    const content = await readPackage(dir, 'kit');
    expect(content.shared).toBeUndefined();
    expect(content.sourceFiles.map((f) => f.relPath)).toEqual(['skills/one/SKILL.md']);
  });

  it('checks them with the rest before an installation', async () => {
    const dir = await tmpDir();
    await writeTree(dir, {
      'skills/one/SKILL.md': skill('one', '../../more.md'),
      'more.md': 'More.',
    });
    expect((await readPackage(dir, 'kit')).sourceFiles.map((f) => f.relPath)).toContain('more.md');
  });
});
