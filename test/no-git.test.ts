import { chmod } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { failureReason, git, lsRemote } from '../src/index.js';
import { cleanupTmp, tmpDir, writeTree } from './helpers.js';

afterAll(cleanupTmp);
afterEach(() => void vi.unstubAllEnvs());

const errorOf = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: { code: string; message: string }) => e,
  );

describe('a computer without git', () => {
  it('says what to install, not what the system answered', async () => {
    vi.stubEnv('PATH', await tmpDir());
    const e = await errorOf(lsRemote('https://github.com/acme/skills'));
    expect(e?.code).toBe('GIT_MISSING');
    expect(e?.message).toContain('https://git-scm.com/downloads');
    expect(e?.message).not.toContain('ENOENT');
  });

  it.skipIf(process.platform === 'win32')('knows the git of macOS that is only a stub', async () => {
    for (const said of [
      'xcode-select: note: No developer tools were found, requesting install.',
      'xcrun: error: invalid active developer path (/Library/Developer/CommandLineTools), missing xcrun',
    ]) {
      const dir = await tmpDir();
      await writeTree(dir, { git: `#!/bin/sh\necho "${said}" >&2\nexit 1\n` });
      await chmod(path.join(dir, 'git'), 0o755);
      vi.stubEnv('PATH', dir);
      expect((await errorOf(git(['--version'])))?.code).toBe('GIT_MISSING');
    }
  });

  it('does not take a missing folder for a missing git', async () => {
    const e = await errorOf(git(['status'], { cwd: path.join(await tmpDir(), 'gone') }));
    expect(e?.code).toBe('GIT_FAILED');
  });

  it('puts no package at fault: catalogs are told nothing', () => {
    expect(failureReason('GIT_MISSING')).toBeUndefined();
  });
});
