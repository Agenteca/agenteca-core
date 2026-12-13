import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ensureMirror, fetchCommit, git, hasCommit, revParse } from '../src/index.js';
import { cleanupTmp, commit, gitRepo, tmpDir } from './helpers.js';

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
    const gitDir = await ensureMirror(`file://${dir}`, { cacheDir });
    expect(await refsOf(gitDir)).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(await revParse(gitDir, 'HEAD')).toBe(release);
    expect(await hasCommit(gitDir, pr)).toBe(false);
    // A commit that only a pull request leads to is fetched on demand.
    expect(await fetchCommit(gitDir, pr)).toBe(true);
  });

  it('makes again a full mirror left by an earlier version', async () => {
    const { dir } = await repoWithPullRequest();
    const cacheDir = await tmpDir('ahub-cache-');
    const url = `file://${dir}`;
    const gitDir = await ensureMirror(url, { cacheDir });
    await git(['--git-dir', gitDir, 'config', 'remote.origin.mirror', 'true']);
    await git(['--git-dir', gitDir, 'update-ref', 'refs/pull/1/head', 'refs/heads/main']);
    const again = await ensureMirror(url, { cacheDir }, false);
    expect(again).toBe(gitDir);
    expect(await refsOf(again)).toEqual(['refs/heads/main', 'refs/tags/v1.0.0']);
    expect(path.basename(again)).toMatch(/^[0-9a-f]{32}$/);
  });
});
