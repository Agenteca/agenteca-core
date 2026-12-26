import { describe, expect, it } from 'vitest';
import {
  canonicalDepString,
  cloneUrl,
  depIdentity,
  isVirtualFile,
  parseCliPackageArg,
  parseDepEntry,
  parseDepString,
} from '../src/index.js';

describe('dependency references (spec §4.3)', () => {
  it('parses the shorthand form', () => {
    const r = parseDepString('acme/tools#v1.2.0');
    expect(r).toMatchObject({
      kind: 'git',
      host: 'github.com',
      owner: 'acme',
      repo: 'tools',
      ref: 'v1.2.0',
      repoUrl: 'github.com/acme/tools',
    });
    expect(cloneUrl(r)).toBe('https://github.com/acme/tools.git');
  });

  it('recognises an explicit host and a virtual subpath', () => {
    const r = parseDepString('gitlab.com/acme/std/instructions/security#main');
    expect(r).toMatchObject({
      host: 'gitlab.com',
      owner: 'acme',
      repo: 'std',
      virtualPath: 'instructions/security',
      ref: 'main',
    });
    expect(depIdentity(r)).toBe('gitlab.com/acme/std/instructions/security');
  });

  it('parses https, ssh and scp URLs', () => {
    expect(parseDepString('https://git.example.com:8443/o/r.git#v1')).toMatchObject({
      form: 'https',
      host: 'git.example.com',
      port: 8443,
      repo: 'r',
      ref: 'v1',
    });
    expect(cloneUrl(parseDepString('ssh://git@git.example.com/o/r'))).toBe(
      'ssh://git@git.example.com/o/r.git',
    );
    expect(cloneUrl(parseDepString('git@github.com:o/r.git'))).toBe('git@github.com:o/r.git');
  });

  it('reads the addresses of GitLab subgroups, Azure DevOps and company servers', () => {
    // [address, repository, folder, address git clones, written form]
    const known: Array<[string, string, string | undefined, string, string]> = [
      [
        'https://gitlab.com/acme/team/ai/skills.git',
        'gitlab.com/acme/team/ai/skills',
        undefined,
        'https://gitlab.com/acme/team/ai/skills.git',
        'gitlab.com/acme/team/ai/skills.git',
      ],
      [
        'git@gitlab.example.com:acme.fr/ai/skills.git',
        'gitlab.example.com/acme.fr/ai/skills',
        undefined,
        'git@gitlab.example.com:acme.fr/ai/skills.git',
        'gitlab.example.com/acme.fr/ai/skills.git',
      ],
      [
        'https://gitlab.com/acme/team/skills.git/packs/pdf',
        'gitlab.com/acme/team/skills',
        'packs/pdf',
        'https://gitlab.com/acme/team/skills.git',
        'gitlab.com/acme/team/skills.git/packs/pdf',
      ],
      [
        'https://acme@dev.azure.com/acme/My%20Project/_git/skills/packs/pdf',
        'dev.azure.com/acme/My Project/skills',
        'packs/pdf',
        'https://dev.azure.com/acme/My%20Project/_git/skills',
        'dev.azure.com/acme/My Project/skills/packs/pdf',
      ],
      [
        'https://dev.azure.com/acme/_git/skills',
        'dev.azure.com/acme/skills/skills',
        undefined,
        'https://dev.azure.com/acme/skills/_git/skills',
        'dev.azure.com/acme/skills/skills',
      ],
      [
        'git@ssh.dev.azure.com:v3/acme/Project/skills',
        'dev.azure.com/acme/Project/skills',
        undefined,
        'git@ssh.dev.azure.com:v3/acme/Project/skills',
        'dev.azure.com/acme/Project/skills',
      ],
      [
        'https://acme.visualstudio.com/DefaultCollection/Project/_git/skills',
        'acme.visualstudio.com/acme/Project/skills',
        undefined,
        'https://acme.visualstudio.com/Project/_git/skills',
        'acme.visualstudio.com/acme/Project/skills',
      ],
      [
        'https://tfs.example.com/tfs/Main/Project/_git/skills/pdf',
        'tfs.example.com/tfs/Main/Project/_git/skills',
        'pdf',
        'https://tfs.example.com/tfs/Main/Project/_git/skills',
        'tfs.example.com/tfs/Main/Project/_git/skills/pdf',
      ],
      [
        'https://bitbucket.example.com/scm/~camille/skills.git',
        'bitbucket.example.com/scm/~camille/skills',
        undefined,
        'https://bitbucket.example.com/scm/~camille/skills.git',
        'bitbucket.example.com/scm/~camille/skills.git',
      ],
      [
        'https://camille@bitbucket.org/acme/skills.git',
        'bitbucket.org/acme/skills',
        undefined,
        'https://bitbucket.org/acme/skills.git',
        'bitbucket.org/acme/skills',
      ],
    ];
    for (const [address, repoUrl, folder, url, written] of known) {
      const r = parseDepString(address);
      expect(r.repoUrl, address).toBe(repoUrl);
      expect(r.virtualPath, address).toBe(folder);
      expect(r.unsure, address).toBeUndefined();
      expect(cloneUrl(r), address).toBe(url);
      expect(canonicalDepString(r), address).toBe(written);
      expect(depIdentity(parseDepString(written)), address).toBe(depIdentity(r));
      expect(parseDepString(written).repoUrl, address).toBe(repoUrl);
    }
  });

  it('says when an address does not tell where the repository ends', () => {
    expect(parseDepString('gitlab.com/acme/team/skills').unsure).toBe(true);
    expect(parseDepString('github.com/acme/mono/tools/sub').unsure).toBeUndefined();
    expect(parseDepString('bitbucket.org/acme/mono/tools/sub').unsure).toBeUndefined();
    // With `path` apart, `git` is the repository alone.
    const r = parseDepEntry({ git: 'https://gitlab.com/acme/team/skills', path: 'packs/pdf' });
    expect(r).toMatchObject({ owner: 'acme/team', repo: 'skills', virtualPath: 'packs/pdf' });
    expect(r.unsure).toBeUndefined();
  });

  it('refuses a password in an address, without repeating it', () => {
    expect(() => parseDepString('https://camille:s3cret@gitlab.com/acme/skills')).toThrowError(
      /camille:\*\*\*@gitlab\.com.*leave the password out/,
    );
    expect(() => parseDepString('dev.azure.com/acme/Project')).toThrowError(/_git/);
  });

  it('recognises local paths', () => {
    expect(parseDepString('./packages/x')).toEqual({ kind: 'local', localPath: './packages/x' });
    expect(parseDepString('..\\sibling').localPath).toBe('../sibling');
  });

  it('rejects strings outside the grammar', () => {
    for (const bad of ['', 'justone', 'a//b', 'a/b/../c', 'ftp://h/o/r', 'a/b#']) {
      expect(() => parseDepString(bad), bad).toThrowError(/invalid dependency/);
    }
  });

  it('normalises to canonical form, removing only the default host (req-mf-009)', () => {
    expect(canonicalDepString(parseDepString('https://github.com/acme/tools.git#v1'))).toBe('acme/tools#v1');
    expect(canonicalDepString(parseDepString('git@github.com:acme/tools.git'))).toBe('acme/tools');
    expect(canonicalDepString(parseDepString('gitlab.com/acme/tools'))).toBe('gitlab.com/acme/tools');
    expect(canonicalDepString(parseDepString('gitlab.com/acme/tools'), 'gitlab.com')).toBe('acme/tools');
  });

  it('parses the object form and refuses git + id (req-mf-011)', () => {
    const r = parseDepEntry({
      git: 'acme/mono',
      path: 'packages/a',
      ref: '^1.0.0',
      alias: 'a',
      skills: ['x'],
    });
    expect(r).toMatchObject({ virtualPath: 'packages/a', ref: '^1.0.0', alias: 'a', skills: ['x'] });
    expect(() => parseDepEntry({ git: 'a/b', id: 'a/b' })).toThrowError(/mutually exclusive/);
    expect(() => parseDepEntry({ git: 'a/b', alias: '..' })).toThrowError(/invalid alias/);
  });

  it('classifies virtual files by extension only (req-mf-008)', () => {
    expect(isVirtualFile('agents/x.agent.md')).toBe(true);
    expect(isVirtualFile('prompts/x.md')).toBe(false);
  });

  it('interprets the CLI arguments (@tag convenience deviation)', () => {
    expect(parseCliPackageArg('acme/tools@v1.2.0')).toEqual({ type: 'dep', dep: 'acme/tools#v1.2.0' });
    expect(parseCliPackageArg('acme/tools#v1')).toEqual({ type: 'dep', dep: 'acme/tools#v1' });
    expect(parseCliPackageArg('git@github.com:acme/tools.git')).toEqual({
      type: 'dep',
      dep: 'git@github.com:acme/tools.git',
    });
    expect(parseCliPackageArg('code-review@officiel')).toEqual({
      type: 'catalog',
      name: 'code-review',
      registry: 'officiel',
    });
    expect(parseCliPackageArg('code-review')).toEqual({ type: 'catalog', name: 'code-review' });
    expect(parseCliPackageArg('./local/pkg')).toEqual({ type: 'dep', dep: './local/pkg' });
  });
});
