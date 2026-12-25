import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import {
  copyCommit,
  ensureMirror,
  fetchCommit,
  git,
  hasCommit,
  materialize,
  revParse,
  treeSha256,
} from '../src/index.js';
import { cleanupTmp, commit, gitRepo, listTree, tmpDir } from './helpers.js';

afterAll(cleanupTmp);

/** A repository with a release tag and a pull request ref, as GitHub publishes them. */
async function repoWithPullRequest(): Promise<{ dir: string; release: string; pr: string }> {
  const { dir } = await gitRepo({ 'SKILL.md': 'v1' }, 'v1.0.0');
  const release = (await git(['rev-parse', 'HEAD'], { cwd: dir })).trim();
  await git(['checkout', '-q', '-b', 'contributor'], { cwd: dir });
  const pr = await commit(dir, { 'SKILL.md': 'proposed' });
  await git(['update-ref', 'refs/pull/1/head', pr], { cwd: dir });
  await git(['checkout', '-q', 'main'], { cwd: dir });
  await git(['branch', '-q', '-D', 'contributor'], { cwd: dir });
  return { dir, release, pr };
}

const refsOf = async (gitDir: string) =>
  (await git(['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)'])).trim().split('\n');

describe('local copies of repositories', () => {
  it('keeps branches and tags, not pull requests, and knows the default branch', async () => {
    const { dir, release, pr } = await repoWithPullRequest();
    const cacheDir = await tmpDir('ahub-cache-');
    const gitDir = await ensureMirror(pathToFileURL(dir).href, { cacheDir });
    expect(await refsOf(gitDir)).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(await revParse(gitDir, 'HEAD')).toBe(release);
    expect(await hasCommit(gitDir, pr)).toBe(false);
    // A commit that only a pull request leads to is fetched on demand.
    expect(await fetchCommit(gitDir, pr)).toBe(true);
  });

  it('makes again a full mirror left by an earlier version', async () => {
    const { dir } = await repoWithPullRequest();
    const cacheDir = await tmpDir('ahub-cache-');
    const url = pathToFileURL(dir).href;
    const gitDir = await ensureMirror(url, { cacheDir });
    await git(['--git-dir', gitDir, 'config', 'remote.origin.mirror', 'true']);
    await git(['--git-dir', gitDir, 'update-ref', 'refs/pull/1/head', 'refs/heads/main']);
    const again = await ensureMirror(url, { cacheDir }, false);
    expect(again).toBe(gitDir);
    expect(await refsOf(again)).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(path.basename(again)).toMatch(/^[0-9a-f]{32}$/);
  });
});

/** A repository that serves lone files, as GitHub does: two versions of a skill next to a large file. */
async function largeRepo(partial = true) {
  const { dir, sha: first } = await gitRepo({
    'skills/one/SKILL.md': 'one, first',
    'skills/[a]b/SKILL.md': 'a name with signs',
    'skills/ab/SKILL.md': 'what those signs would match',
    'agents/alone.agent.md': 'alone',
    'agents/other.agent.md': 'other',
    'website/film.txt': 'large '.repeat(1000),
  });
  const second = await commit(dir, { 'skills/one/SKILL.md': 'one, second' });
  if (partial) await git(['config', 'uploadpack.allowFilter', 'true'], { cwd: dir });
  const opts = { cacheDir: await tmpDir('ahub-cache-') };
  return { dir, url: pathToFileURL(dir).href, first, second, opts };
}

/** Whether the local copy has a file, without fetching it. */
const holds = async (gitDir: string, commitId: string, file: string): Promise<boolean> => {
  const oid = (await git(['--git-dir', gitDir, 'rev-parse', `${commitId}:${file}`])).trim();
  const all = await git(['--git-dir', gitDir, 'cat-file', '--batch-all-objects', '--batch-check']);
  return all.includes(oid);
};

describe('copy of what an installation needs', () => {
  it('brings the files of the folder only, without the past of the repository', async () => {
    const { url, first, second, opts } = await largeRepo();
    const copy = (await copyCommit(url, second, opts, 'skills/one'))!;
    expect(copy.complete).toBe(false);
    expect(await holds(copy.gitDir, second, 'skills/one/SKILL.md')).toBe(true);
    expect(await holds(copy.gitDir, second, 'website/film.txt')).toBe(false);
    expect(await holds(copy.gitDir, second, 'agents/alone.agent.md')).toBe(false);
    expect((await git(['--git-dir', copy.gitDir, 'rev-list', second])).trim()).toBe(second);

    const out = await tmpDir();
    await materialize(copy.gitDir, second, out, 'skills/one');
    expect(await listTree(out)).toEqual(['skills/one/SKILL.md']);

    // The same copy receives another folder, a file, an earlier version, then everything.
    for (const [commitId, folder, file, absent] of [
      [second, 'skills/[a]b', 'skills/[a]b/SKILL.md', 'skills/ab/SKILL.md'],
      [second, 'agents/alone.agent.md', 'agents/alone.agent.md', 'agents/other.agent.md'],
      [first, 'skills/one', 'skills/one/SKILL.md', 'website/film.txt'],
      [first, undefined, 'website/film.txt', undefined],
    ] as const) {
      const again = (await copyCommit(url, commitId, opts, folder))!;
      expect(again).toEqual(copy);
      expect(await holds(copy.gitDir, commitId, file)).toBe(true);
      if (absent) expect(await holds(copy.gitDir, commitId, absent)).toBe(false);
    }
    expect(await readdir(path.join(opts.cacheDir, 'git'))).toEqual([path.basename(copy.gitDir)]);
  });

  it('needs the network once', async () => {
    const { dir, url, second, opts } = await largeRepo();
    await copyCommit(url, second, opts, 'skills/one');
    await git(['config', 'core.repositoryformatversion', '99'], { cwd: dir });
    expect((await copyCommit(url, second, opts, 'skills/one'))!.complete).toBe(false);
    await expect(copyCommit(url, second, opts, 'agents/alone.agent.md')).rejects.toThrow();
  });

  it('works several at a time in the same copy', async () => {
    const { url, first, second, opts } = await largeRepo();
    const folders = ['skills/one', 'agents/alone.agent.md', undefined, 'skills/[a]b'];
    const copies = await Promise.all(
      [first, second].flatMap((c) => folders.map((folder) => copyCommit(url, c, opts, folder))),
    );
    expect(new Set(copies.map((c) => c!.gitDir)).size).toBe(1);
    expect(copies.every((c) => !c!.complete)).toBe(true);
  });

  it('takes everything of the version from a server that does not sort the files', async () => {
    const { url, second, opts } = await largeRepo(false);
    const copy = (await copyCommit(url, second, opts, 'skills/one'))!;
    expect(copy.complete).toBe(false);
    expect(await holds(copy.gitDir, second, 'website/film.txt')).toBe(true);
  });

  it('uses the whole copy when it is there, and does not find a commit that does not exist', async () => {
    const { dir, url, first, opts } = await largeRepo();
    expect(await copyCommit(url, 'a'.repeat(40), opts, 'skills/one')).toBeUndefined();
    const whole = await ensureMirror(url, opts, false);
    expect(await copyCommit(url, first, opts, 'skills/one')).toEqual({ gitDir: whole, complete: true });
    const third = await commit(dir, { 'skills/one/SKILL.md': 'one, third' });
    expect(await copyCommit(url, third, opts, 'skills/one')).toEqual({ gitDir: whole, complete: true });
    expect(existsSync(`${whole}-part/HEAD`)).toBe(true);
  });

  it('hashes a folder, a file and a repository the same way', async () => {
    const { dir, second } = await largeRepo();
    const gitDir = path.join(dir, '.git');
    const alone = await gitRepo({ 'SKILL.md': 'one, second' });
    const file = await gitRepo({ 'alone.agent.md': 'alone' });
    const whole = (r: { dir: string; sha: string }) => treeSha256(path.join(r.dir, '.git'), r.sha);
    expect(await treeSha256(gitDir, second, 'skills/one')).toBe(await whole(alone));
    expect(await treeSha256(gitDir, second, 'agents/alone.agent.md')).toBe(await whole(file));
    expect(await treeSha256(gitDir, second, 'skills/one')).not.toBe(await treeSha256(gitDir, second));
  });
});
