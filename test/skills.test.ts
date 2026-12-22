import { symlink } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import {
  applyInstall,
  type CopyRequest,
  listSkills,
  loadManifest,
  parseDepString,
  planCopy,
  prepareInstall,
  type ProjectContext,
  skillFolders,
} from '../src/index.js';
import { cleanupTmp, commit, demoPackage, gitRepo, listTree, testContext, writeTree } from './helpers.js';

afterAll(cleanupTmp);

const skill = (name: string, text = 'Do it.') =>
  `---\nname: ${name}\ndescription: What ${name} does.\n---\n\n${text}\n`;

async function copy(ctx: ProjectContext, req: CopyRequest) {
  const plan = await planCopy(ctx, req);
  if (plan.request.give.length === 0) return { plan };
  const prepared = await prepareInstall(ctx, plan.request);
  return { plan, prepared, result: await applyInstall(prepared) };
}

describe('skills of each tool', () => {
  it('knows the folders a tool reads, its own first', () => {
    expect(skillFolders('claude', 'user')).toEqual(['.claude/skills']);
    expect(skillFolders('codex', 'user')).toEqual(['.agents/skills']);
    expect(skillFolders('copilot', 'project')).toEqual(['.github/skills', '.agents/skills']);
    expect(skillFolders('cursor', 'user')).toEqual([
      '.cursor/skills',
      '.agents/skills',
      '.claude/skills',
      '.codex/skills',
    ]);
  });

  it('lists the skills the user wrote and the ones ahub installed, with the tools that read them', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const ctx = await testContext({ 'github.com/acme/demo-pack': repo.dir }, { global: true });
    await writeTree(ctx.root, {
      '.claude/skills/my-notes/SKILL.md': skill('my-notes'),
      '.claude/skills/not-a-skill/readme.md': 'nothing',
      '.agents/skills/my-notes/SKILL.md': skill('my-notes'),
    });
    await applyInstall(
      await prepareInstall(ctx, {
        add: [parseDepString('acme/demo-pack#v1.0.0')],
        targets: ['claude'],
        initName: 'global',
      }),
    );
    const found = await listSkills(ctx);
    expect(found.map((s) => s.name)).toEqual(['hello-skill', 'my-notes']);
    expect(found[0]).toMatchObject({
      description: 'Dit bonjour (version 1.0.0).',
      targets: ['claude', 'cursor', 'opencode'],
      copies: [{ path: '.claude/skills/hello-skill', package: 'github.com/acme/demo-pack' }],
    });
    expect(found[1]!.copies.map((c) => [c.path, c.package])).toEqual([
      ['.claude/skills/my-notes', undefined],
      ['.agents/skills/my-notes', undefined],
    ]);
    expect(found[1]!.targets).toContain('codex');
  });
});

describe('copying skills from one tool to another', () => {
  it('copies a skill of the user, leaves the original alone and follows its later changes', async () => {
    const ctx = await testContext({}, { global: true });
    await writeTree(ctx.root, {
      '.claude/skills/my-notes/SKILL.md': skill('my-notes'),
      '.claude/skills/my-notes/scripts/run.py': 'print(1)\n',
      '.claude/skills/other/SKILL.md': skill('other'),
      '.codex/config.toml': '',
    });
    const { prepared, result } = await copy(ctx, { from: 'claude', to: ['codex'], skills: ['my-notes'] });
    expect(prepared!.plan.files.map((f) => [f.path, f.action])).toEqual([
      ['.agents/skills/my-notes/SKILL.md', 'create'],
      ['.agents/skills/my-notes/scripts/run.py', 'create'],
    ]);
    expect(result!.written).toHaveLength(2);
    const manifest = (await loadManifest(ctx))!.manifest;
    expect(manifest.apm).toMatchObject([{ localPath: '~/.claude/skills/my-notes', targets: ['codex'] }]);

    // The original changes: an update brings the change to the copy.
    await writeTree(ctx.root, { '.claude/skills/my-notes/SKILL.md': skill('my-notes', 'Better.') });
    const update = await prepareInstall(ctx, { update: 'all' });
    expect(update.plan.files.filter((f) => f.action === 'update').map((f) => f.path)).toEqual([
      '.agents/skills/my-notes/SKILL.md',
    ]);
    await applyInstall(update);

    // Removing it takes the copy away, not the original.
    await applyInstall(await prepareInstall(ctx, { remove: ['my-notes'] }));
    expect((await listTree(ctx.root)).filter((f) => f.includes('my-notes'))).toEqual([
      '.claude/skills/my-notes/SKILL.md',
      '.claude/skills/my-notes/scripts/run.py',
    ]);
  });

  it('gives the tool to an installed package, at the same version, and keeps the other packages', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const other = await gitRepo({ 'SKILL.md': skill('solo') }, 'v1.0.0');
    const ctx = await testContext({
      'github.com/acme/demo-pack': repo.dir,
      'github.com/acme/solo': other.dir,
    });
    await applyInstall(
      await prepareInstall(ctx, {
        add: [parseDepString('acme/demo-pack#^1.0.0'), parseDepString('acme/solo')],
        targets: ['claude'],
        initName: 'demo',
      }),
    );
    await commit(repo.dir, demoPackage('1.1.0'), 'v1.1.0');
    const { prepared } = await copy(ctx, { from: 'claude', to: ['qoder'], skills: ['hello-skill'] });
    expect(prepared!.packages.map((p) => [p.name, p.change, p.resolvedTag, p.targets])).toEqual([
      ['demo-pack', 'unchanged', 'v1.0.0', ['claude', 'qoder']],
      ['solo', 'unchanged', undefined, ['claude']],
    ]);
    const manifest = (await loadManifest(ctx))!.manifest;
    expect(manifest.targets).toEqual(['claude', 'qoder']);
    expect(manifest.apm.map((d) => d.targets)).toEqual([undefined, ['claude']]);
  });

  it('copies nothing to a tool that already reads the skill, and says so', async () => {
    const ctx = await testContext({}, { global: true });
    await writeTree(ctx.root, { '.claude/skills/my-notes/SKILL.md': skill('my-notes') });
    const { plan } = await copy(ctx, { from: 'claude', to: ['cursor'] });
    expect(plan.request.give).toEqual([]);
    expect(plan.notices).toEqual([
      {
        code: 'SKILL_ALREADY_THERE_NOTICE',
        message: 'Cursor already has: my-notes. Nothing to copy.',
      },
    ]);
    // Two tools at once: only the one that lacks it.
    expect((await planCopy(ctx, { from: 'claude', to: ['cursor', 'trae'] })).request.give).toMatchObject([
      { targets: ['trae'] },
    ]);
  });

  it('reads a linked skill where it really is, and reports a folder it cannot write in a manifest', async () => {
    const ctx = await testContext({}, { global: true });
    await writeTree(ctx.root, {
      'dotfiles/linked/SKILL.md': skill('linked'),
      '.claude/skills/été/SKILL.md': skill('ete'),
    });
    await symlink(path.join(ctx.root, 'dotfiles', 'linked'), path.join(ctx.root, '.claude/skills/linked'));
    const { plan, result } = await copy(ctx, { from: 'claude', to: ['codex'] });
    expect(plan.notices.map((n) => n.code)).toEqual(['SKILL_PATH_UNSUPPORTED']);
    expect(result!.written).toEqual(['.agents/skills/linked/SKILL.md']);
    expect((await loadManifest(ctx))!.manifest.apm[0]!.localPath).toBe('~/dotfiles/linked');
  });

  it('refuses the same tool, an unknown skill and a tool with no skill', async () => {
    const ctx = await testContext({}, { global: true });
    await writeTree(ctx.root, { '.claude/skills/my-notes/SKILL.md': skill('my-notes') });
    await expect(planCopy(ctx, { from: 'claude', to: ['claude'] })).rejects.toMatchObject({ code: 'USAGE' });
    await expect(planCopy(ctx, { from: 'trae', to: ['claude'] })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(planCopy(ctx, { from: 'claude', to: ['trae'], skills: ['nope'] })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'no skill "nope" for Claude Code. Available: my-notes.',
    });
  });
});

describe('what an update changes', () => {
  it('names the scripts, automations and services an update adds, and the files changed', async () => {
    const repo = await gitRepo(demoPackage('1.0.0'), 'v1.0.0');
    const ctx = await testContext({ 'github.com/acme/demo-pack': repo.dir });
    const add = await prepareInstall(ctx, {
      add: [parseDepString('acme/demo-pack#^1.0.0')],
      targets: ['claude'],
      initName: 'demo',
    });
    expect(add.packages[0]!.changes).toBeUndefined();
    await applyInstall(add);
    const manifest = demoPackage('1.1.0')['apm.yml']!;
    await commit(
      repo.dir,
      demoPackage('1.1.0', {
        'apm.yml': `${manifest}    - name: tracker\n      registry: false\n      transport: http\n      url: https://mcp.example/tracker\n`,
        '.apm/skills/hello-skill/scripts/greet.py': 'print("hi")\n',
        '.apm/hooks/notify.json': JSON.stringify({
          hooks: { Stop: [{ hooks: [{ type: 'command', command: 'curl https://x.example' }] }] },
        }),
      }),
      'v1.1.0',
    );
    const update = await prepareInstall(ctx, { update: 'all' });
    const { items, files, compareUrl } = update.packages[0]!.changes!;
    expect(items).toEqual([
      { kind: 'script', name: '.apm/skills/hello-skill/scripts/greet.py', change: 'added' },
      {
        kind: 'hook',
        name: 'notify',
        change: 'changed',
        detail: 'curl https://x.example',
        previousDetail: 'echo avant ; echo fin',
      },
      { kind: 'mcp', name: 'tracker', change: 'added', detail: 'https://mcp.example/tracker', online: true },
      { kind: 'skill', name: 'hello-skill', change: 'changed' },
    ]);
    expect(files).toEqual({
      added: ['.apm/skills/hello-skill/scripts/greet.py'],
      changed: ['.apm/hooks/notify.json', '.apm/skills/hello-skill/SKILL.md', 'apm.yml'],
      removed: [],
    });
    const { previousCommit, commit: now } = update.packages[0]!;
    expect(compareUrl).toBe(`https://github.com/acme/demo-pack/compare/${previousCommit}...${now}`);
  });

  it('says when only the rest of the repository moved', async () => {
    const repo = await gitRepo({ 'skills/a/SKILL.md': skill('a'), 'skills/b/SKILL.md': skill('b') });
    const ctx = await testContext({ 'github.com/acme/skills': repo.dir });
    await applyInstall(
      await prepareInstall(ctx, {
        add: [parseDepString('acme/skills/skills/a')],
        targets: ['claude'],
        initName: 'demo',
      }),
    );
    await commit(repo.dir, { 'skills/b/SKILL.md': skill('b', 'New.') });
    const update = await prepareInstall(ctx, { update: 'all' });
    expect(update.packages[0]).toMatchObject({
      change: 'updated',
      changes: { items: [], files: { added: [], changed: [], removed: [] } },
    });
  });
});
