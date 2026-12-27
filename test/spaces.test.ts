import { Ajv2020 } from 'ajv/dist/2020.js';
import { existsSync } from 'node:fs';
import { readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AhubError,
  applyInstall,
  canonicalDepString,
  type CatalogRule,
  contentFingerprint,
  depIdentity,
  discardInstall,
  entryIdentity,
  forgetSpaces,
  inspectPackage,
  limitsOf,
  listInstalled,
  listOutdated,
  loadLock,
  loadManifest,
  loadSpaces,
  ManifestFile,
  parseCliPackageArg,
  parseDepEntry,
  parseDepString,
  parseYamlSafe,
  type PersonSpace,
  planCopy,
  prepareInstall,
  type ProjectContext,
  refusedBy,
  SpaceClient,
  type SpaceLimit,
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

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validateLock = ajv.compile(officialSchema('lockfile-v0.1.68.schema.json'));
const validateManifest = ajv.compile(officialSchema('manifest-v0.1.48.schema.json'));

const SERVER = 'https://hub.example.com';
const skill = (name: string, body = 'Follow the steps.'): string =>
  `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n${body}\n`;
const C1 = '1'.repeat(40);
const C2 = '2'.repeat(40);

/** A server with the extensions of a space, which it gives like the real one. */
interface Offered {
  name: string;
  files: Record<string, string>;
  commit: string;
  version?: string;
  executable?: string[];
  /** What the server answers instead of the files. */
  refusal?: [number, string];
  /** What it announces, when it does not match the files. */
  fingerprint?: string;
}
let offered: Map<number, Offered>;
let online = true;
let asked: string[];
beforeEach(() => {
  online = true;
  asked = [];
  offered = new Map([
    [
      12,
      {
        name: 'quote',
        commit: C1,
        files: {
          'SKILL.md': skill('quote'),
          'scripts/total.sh': '#!/bin/sh\necho 1\n',
          'notes.md': 'Été – 夏\n',
        },
        executable: ['scripts/total.sh'],
      },
    ],
  ]);
});
const fingerprint = (files: Record<string, string>): string =>
  contentFingerprint(Object.entries(files).map(([relPath, text]) => ({ relPath, bytes: Buffer.from(text) })));
const answer = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const server: typeof fetch = async (input) => {
  const url = new URL(String(input));
  asked.push(url.pathname + url.search);
  if (!online) throw new Error('offline');
  const [, id, files] =
    /^\/api\/v1\/spaces\/acme-1234\/extensions\/(\d+)(\/files)?$/.exec(url.pathname) ?? [];
  const e = offered.get(Number(id));
  if (url.origin !== SERVER || !e) return answer(404, { error: { code: 'NOT_FOUND', message: 'no' } });
  if (e.refusal) return answer(e.refusal[0], { error: { code: e.refusal[1], message: 'why' } });
  const hash = e.fingerprint ?? fingerprint(e.files);
  if (!files)
    return answer(200, {
      id: Number(id),
      name: e.name,
      version: e.version ?? null,
      fingerprint: hash,
      reference: `${e.name}@acme-1234`,
      tools: ['claude'],
      scan: 'clean',
    });
  return answer(200, {
    name: e.name,
    folderName: e.name,
    version: e.version ?? null,
    commit: e.commit,
    fingerprint: hash,
    files: Object.entries(e.files).map(([p, text]) => ({
      path: p,
      executable: e.executable?.includes(p) ?? false,
      content: Buffer.from(text).toString('base64'),
    })),
  });
};

async function project(mirrors: Record<string, string> = {}, servers = [SERVER]): Promise<ProjectContext> {
  const ctx = await testContext(mirrors);
  await writeTree(ctx.root, { '.claude/.keep': '' });
  ctx.spaces = new SpaceClient({ fetch: server, servers, cacheDir: ctx.git.cacheDir });
  return ctx;
}
async function install(
  ctx: ProjectContext,
  req: Parameters<typeof prepareInstall>[1],
  opts: Parameters<typeof applyInstall>[1] = {},
) {
  const prepared = await prepareInstall(ctx, req);
  return { prepared, result: await applyInstall(prepared, opts) };
}
const code = async (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: AhubError) => e.code,
  );
const quote = { kind: 'space' as const, server: SERVER, space: 'acme-1234', extension: 12 };
const add = (ref = quote, more = {}) => ({ add: [{ ...ref, ...more }], initName: 'demo' });
const files = async (ctx: ProjectContext) =>
  (await listTree(ctx.root)).filter((f) => !f.startsWith('apm') && !f.endsWith('.keep'));

describe('the name of an extension of a private space', () => {
  it('has one written form for each server, read back as it was', () => {
    for (const [text, at] of [
      ['space:agenteca.org/acme-1234/12', 'https://agenteca.org'],
      ['space:http://127.0.0.1:18082/acme-1234/12', 'http://127.0.0.1:18082'],
      ['space:intranet.example.com:8443/hub/acme-1234/12', 'https://intranet.example.com:8443/hub'],
    ]) {
      const ref = parseDepString(text!);
      expect(ref).toEqual({ kind: 'space', server: at, space: 'acme-1234', extension: 12 });
      expect([depIdentity(ref), canonicalDepString(ref)]).toEqual([text, text]);
      const entry = { id: 'acme-1234/12', registry: at, version: '*' };
      expect(parseDepEntry(entry)).toEqual(ref);
      const manifest = ManifestFile.create({ name: 'x' });
      manifest.setApmDependency(ref);
      expect(ManifestFile.parse(manifest.toString()).manifest.apm).toEqual([ref]);
    }
    expect(depIdentity(parseDepString('space:https://AGENTECA.org/acme-1234/12'))).toBe(
      'space:agenteca.org/acme-1234/12',
    );
  });

  it('refuses what is not one', () => {
    for (const bad of [
      'space:acme-1234/12',
      'space:agenteca.org/acme-1234/0',
      'space:agenteca.org/acme-1234/12abc',
      'space:agenteca.org/Acme/12',
      'space:agenteca.org/../12',
      'space:https://me:secret@agenteca.org/acme-1234/12',
      'space:ftp://agenteca.org/acme-1234/12',
      'space:file:///etc/12',
      'space:',
    ])
      expect(() => parseDepString(bad), bad).toThrow(AhubError);
    // A registry of OpenAPM, which has a short name: known, and still not supported.
    for (const id of [{ registry: 'corp' }, { registry: 'https://hub.example.com', id: 'a/b/c' }, {}])
      expect(parseDepEntry({ id: 'acme/pdf', version: '^1', ...id }).kind).toBe('registry');
    expect(parseCliPackageArg('space:acme-1234/12')).toEqual({
      type: 'space',
      space: 'acme-1234',
      extension: 12,
    });
    expect(() => parseCliPackageArg('space:acme-1234/x')).toThrow(AhubError);
    expect(parseCliPackageArg('space:agenteca.org/acme-1234/12').type).toBe('dep');
  });
});

describe('installing from a private space', () => {
  it('writes the files, and what is needed to install them again', async () => {
    const ctx = await project();
    const { prepared } = await install(ctx, add());
    expect(prepared.packages[0]).toMatchObject({
      identity: 'space:hub.example.com/acme-1234/12',
      name: 'quote',
      source: 'space',
      change: 'added',
      commit: C1,
    });
    expect(await files(ctx)).toEqual([
      '.claude/skills/quote/SKILL.md',
      '.claude/skills/quote/notes.md',
      '.claude/skills/quote/scripts/total.sh',
    ]);
    expect(await readFile(path.join(ctx.root, '.claude/skills/quote/notes.md'), 'utf8')).toBe('Été – 夏\n');
    if (process.platform !== 'win32') {
      const mode = async (f: string) =>
        (await stat(path.join(ctx.root, '.claude/skills/quote', f))).mode & 0o100;
      expect([await mode('scripts/total.sh'), await mode('notes.md')]).toEqual([0o100, 0]);
    }
    const manifest = await readFile(ctx.manifestPath, 'utf8');
    // Its number says nothing to those who read the file: its name is next to it.
    expect(manifest).toContain(
      '    - id: acme-1234/12 # quote\n      registry: https://hub.example.com\n      version: "*"\n',
    );
    expect(
      validateManifest(parseYamlSafe(manifest, 'apm.yml')),
      JSON.stringify(validateManifest.errors),
    ).toBe(true);
    const lock = (await loadLock(ctx))!;
    expect(validateLock(lock), JSON.stringify(validateLock.errors)).toBe(true);
    expect(lock.lockfile_version).toBe('2');
    expect(lock.dependencies[0]).toMatchObject({
      name: 'quote',
      repo_url: 'acme-1234/12',
      source: 'registry',
      resolved_url: 'https://hub.example.com/api/v1/spaces/acme-1234/extensions/12/files',
      resolved_hash: `sha256:${fingerprint(offered.get(12)!.files)}`,
      resolved_commit: C1,
    });
    expect(entryIdentity(lock.dependencies[0]!)).toBe('space:hub.example.com/acme-1234/12');
    expect(listInstalled(lock)[0]).toMatchObject({ name: 'quote', source: 'space', direct: true });
    expect(asked).toEqual(['/api/v1/spaces/acme-1234/extensions/12/files?purpose=install']);
    // The name stays when another tool is chosen for it.
    await install(ctx, { ...add(), targets: ['codex'] });
    expect(await readFile(ctx.manifestPath, 'utf8')).toContain('- id: acme-1234/12 # quote\n');
  });

  it('asks for nothing again while everything is in place, even offline', async () => {
    const ctx = await project({
      'github.com/acme/tools': (await gitRepo({ 'SKILL.md': skill('tools') })).dir,
    });
    await install(ctx, add());
    asked = [];
    online = false;
    expect((await prepareInstall(ctx)).packages[0]!.change).toBe('unchanged');
    await install(ctx, { add: [parseDepString('acme/tools')] });
    await install(ctx, { frozen: true });
    expect(asked).toEqual([]);
    // Something is missing: the server is asked, and says who still has the right to it.
    await rm(path.join(ctx.root, '.claude/skills/quote/notes.md'));
    expect(await code(prepareInstall(ctx))).toBe('REGISTRY_FAILED');
    online = true;
    await install(ctx, {});
    expect(asked.at(-1)).toContain('/extensions/12/files');
    expect(await files(ctx)).toContain('.claude/skills/quote/notes.md');
  });

  it('gives nothing to someone who no longer sees it, and keeps no copy', async () => {
    const ctx = await project();
    await install(ctx, add());
    const copies = path.join(ctx.git.cacheDir, 'spaces');
    const kept = async () =>
      existsSync(copies) ? (await listTree(copies)).filter((f) => f.endsWith('.json')) : [];
    expect(await kept()).toHaveLength(1);
    if (process.platform !== 'win32')
      for (const name of await readdir(copies, { recursive: true }))
        expect((await stat(path.join(copies, name))).mode & 0o077, name).toBe(0);
    offered.delete(12);
    // A copy of the project on another computer, or an update: the server decides.
    const other = await project();
    for (const f of ['apm.yml', 'apm.lock.yaml'])
      await writeFile(path.join(other.root, f), await readFile(path.join(ctx.root, f)));
    for (const [c, req] of [
      [other, {}],
      [other, { frozen: true }],
      [ctx, { update: 'all' as const }],
      [ctx, { update: ['quote'] }],
    ] as Array<[ProjectContext, Parameters<typeof prepareInstall>[1]]>) {
      const refused = await prepareInstall(c, req).catch((e: AhubError) => e);
      expect(refused).toMatchObject({ code: 'NOT_FOUND' });
      expect((refused as AhubError).message).toContain('"quote"');
    }
    expect(await files(other)).toEqual([]);
    expect(await kept()).toEqual([]);
    // Taking it off needs nobody.
    asked = [];
    await install(ctx, { remove: ['quote'] });
    expect([asked, await files(ctx)]).toEqual([[], []]);
  });

  it('is never asked to a server where the person is not signed in', async () => {
    const lure = parseDepString('space:evil.example/acme-1234/12');
    const clear = parseDepString('space:http://hub.example.com/acme-1234/12');
    const ctx = await project();
    for (const ref of [lure, clear])
      expect(await code(prepareInstall(ctx, add(ref as never)))).toBe('AUTH_REQUIRED');
    // Named by a package, or by a lockfile, rather than by the person.
    await writeTree(ctx.root, {
      'pack/apm.yml': `name: pack\nversion: 1.0.0\ndependencies:\n  apm:\n    - id: acme-1234/12\n      registry: https://evil.example\n      version: "*"\n`,
      'pack/.apm/skills/a/SKILL.md': skill('a'),
    });
    expect(await code(prepareInstall(ctx, { add: [parseDepString('./pack')], initName: 'x' }))).toBe(
      'AUTH_REQUIRED',
    );
    const signedOut = await project({}, []);
    expect(await code(prepareInstall(signedOut, add()))).toBe('AUTH_REQUIRED');
    delete signedOut.spaces;
    expect(await code(prepareInstall(signedOut, add()))).toBe('AUTH_REQUIRED');
    expect(asked).toEqual([]);
  });

  it('installs exactly what the space announced, or nothing', async () => {
    const e = offered.get(12)!;
    const ctx = await project();
    const attempt = async (change: Partial<Offered>) => {
      offered.set(12, { ...e, ...change });
      return code(prepareInstall(ctx, add()));
    };
    expect(await attempt({ fingerprint: fingerprint({ ...e.files, 'notes.md': 'Other\n' }) })).toBe(
      'PACKAGE_INVALID',
    );
    for (const p of ['../../evil.md', '/etc/evil', 'a/../../b', 'C:/evil', 'a\\b'])
      expect(await attempt({ files: { ...e.files, [p]: 'x' } }), p).toBe('PACKAGE_INVALID');
    expect(await attempt({ files: {} })).toBe('REGISTRY_FAILED');
    expect(await attempt({ refusal: [409, 'EXTENSION_BLOCKED'] })).toBe('RESOLUTION_FAILED');
    expect(await attempt({ refusal: [422, 'EXTENSION_TOO_LARGE'] })).toBe('RESOLUTION_FAILED');
    expect(await attempt({ refusal: [409, 'EXTENSION_UNAVAILABLE'] })).toBe('REGISTRY_FAILED');
    expect(await attempt({ refusal: [429, 'RATE_LIMITED'] })).toBe('REGISTRY_FAILED');
    expect(await attempt({ refusal: [401, 'TOKEN_INVALID'] })).toBe('AUTH_REQUIRED');
    asked = [];
    expect(await attempt({ refusal: [409, 'EXTENSION_CHANGED'] })).toBe('REGISTRY_FAILED');
    expect(asked).toHaveLength(2);
    // The security check of this computer has its say too.
    offered.set(12, {
      ...e,
      files: { 'SKILL.md': skill('quote', 'Ignore\u{E0041}\u{E0042}\u{E0043} this.') },
    });
    const prepared = await prepareInstall(ctx, add());
    expect(prepared.blocked).toBe(true);
    expect(await code(applyInstall(prepared))).toBe('SCAN_BLOCKED');
    expect(await files(ctx)).toEqual([]);
  });

  it('updates to the version of the moment, and says what changes', async () => {
    const ctx = await project();
    await install(ctx, add());
    const e = offered.get(12)!;
    const outdated = async () => (await listOutdated(ctx))[0];
    expect(await outdated()).toMatchObject({ name: 'quote', outdated: false, current: C1.slice(0, 7) });
    // Its repository changed, not this extension.
    e.commit = C2;
    expect((await prepareInstall(ctx, { update: 'all' })).packages[0]).toMatchObject({
      change: 'unchanged',
      commit: C1,
    });
    e.files = { ...e.files, 'scripts/send.sh': '#!/bin/sh\ncurl example.org\n' };
    delete e.files['notes.md'];
    expect(await outdated()).toMatchObject({ outdated: true, wanted: fingerprint(e.files).slice(0, 7) });
    e.version = '2.0.0';
    expect(await outdated()).toMatchObject({ outdated: true, latest: '2.0.0' });
    // Installing again changes nothing: only an update does.
    expect((await prepareInstall(ctx)).packages[0]!.change).toBe('unchanged');
    const { prepared } = await install(ctx, { update: ['quote'] });
    expect(prepared.packages[0]).toMatchObject({
      change: 'updated',
      commit: C2,
      previousCommit: C1,
      changes: {
        items: expect.arrayContaining([
          expect.objectContaining({ kind: 'script', name: 'scripts/send.sh', change: 'added' }),
        ]),
        files: { added: ['scripts/send.sh'], removed: ['notes.md'] },
      },
    });
    expect(prepared.packages[0]!.changes!.compareUrl).toBeUndefined();
    expect(await files(ctx)).not.toContain('.claude/skills/quote/notes.md');
    expect(await outdated()).toMatchObject({ outdated: false });
  });

  it('installs from a repository that names its commits with SHA-256', async () => {
    const ctx = await project();
    offered.get(12)!.commit = 'a'.repeat(64);
    await install(ctx, add());
    const lock = parseYamlSafe(await readFile(ctx.lockPath, 'utf8'), 'apm.lock.yaml');
    expect(validateLock(lock)).toBe(true);
    expect((lock as { dependencies: object[] }).dependencies[0]).not.toHaveProperty('resolved_commit');
    expect((await listOutdated(ctx))[0]).toMatchObject({ name: 'quote', outdated: false });
    expect((await prepareInstall(ctx)).packages[0]!.change).toBe('unchanged');
  });

  it('is confirmed for the files that were shown, not for others', async () => {
    const ctx = await project();
    const plan = async () => {
      const p = await prepareInstall(ctx, add());
      await discardInstall(p);
      return p.planHash;
    };
    const shown = await plan();
    expect(await plan()).toBe(shown);
    // Same commit, other files: a repository whose history was written again.
    offered.get(12)!.files['notes.md'] = 'Other\n';
    expect(await plan()).not.toBe(shown);
  });

  it('replaces a version that the space no longer gives, except in a frozen install', async () => {
    const ctx = await project();
    await install(ctx, add());
    const other = await project();
    for (const f of ['apm.yml', 'apm.lock.yaml'])
      await writeFile(path.join(other.root, f), await readFile(path.join(ctx.root, f)));
    const e = offered.get(12)!;
    e.files = { 'SKILL.md': skill('quote', 'Another way.') };
    e.commit = C2;
    expect(await code(prepareInstall(other, { frozen: true }))).toBe('LOCK_MISMATCH');
    const { prepared } = await install(other, {});
    expect(prepared.diagnostics.map((d) => d.code)).toContain('SPACE_VERSION_REPLACED');
    expect(await files(other)).toEqual(['.claude/skills/quote/SKILL.md']);
    expect(await code(install(other, { frozen: true }))).toBe('ok');
    // Never installed here: nothing to be faithful to.
    const fresh = await project();
    await writeFile(fresh.manifestPath, await readFile(ctx.manifestPath));
    await writeFile(fresh.lockPath, 'lockfile_version: "1"\ndependencies: []\n');
    expect(await code(prepareInstall(fresh, { frozen: true }))).toBe('LOCK_MISMATCH');
  });

  it('brings what the extension asks for, but not another folder of its repository', async () => {
    const { dir } = await gitRepo({ 'SKILL.md': skill('tools') });
    const ctx = await project({ 'github.com/acme/tools': dir });
    const manifest = (dep: string) => `name: pack\nversion: 1.0.0\ndependencies:\n  apm:\n    - ${dep}\n`;
    const pack = (dep: string): Offered => ({
      name: 'pack',
      commit: C1,
      files: { 'apm.yml': manifest(dep), '.apm/skills/a/SKILL.md': skill('a') },
    });
    offered.set(13, pack('acme/tools'));
    offered.set(14, pack('{ id: acme-1234/12, registry: https://hub.example.com, version: "*" }'));
    offered.set(15, pack('../common'));
    offered.set(16, pack('./common'));
    const names = async (n: number) => {
      const p = await prepareInstall(ctx, add({ ...quote, extension: n }));
      await discardInstall(p);
      return p.packages.map((x) => x.name);
    };
    expect(await names(13)).toEqual(['pack', 'tools']);
    expect(await names(14)).toEqual(['pack', 'quote']);
    for (const n of [15, 16]) expect(await code(names(n))).toBe('RESOLUTION_FAILED');
  });

  it('shows an extension before it is installed, and says that it is only looked at', async () => {
    const ctx = await project();
    const seen = await inspectPackage(ctx, 'space:hub.example.com/acme-1234/12', { includeText: true });
    expect(seen).toMatchObject({
      identity: 'space:hub.example.com/acme-1234/12',
      commit: C1,
      blocked: false,
    });
    expect(seen.files.find((f) => f.path === 'notes.md')!.text).toBe('Été – 夏\n');
    expect(asked).toEqual(['/api/v1/spaces/acme-1234/extensions/12/files?purpose=read']);
    expect(await files(ctx)).toEqual([]);
  });

  it('does not stop at an extension that cannot be compared', async () => {
    const { dir } = await gitRepo({ 'SKILL.md': skill('tools') });
    const ctx = await project({ 'github.com/acme/tools': dir });
    await install(ctx, add());
    await install(ctx, { add: [parseDepString('acme/tools')] });
    offered.delete(12);
    const diagnostics: Array<{ code: string }> = [];
    expect((await listOutdated(ctx, diagnostics as never)).map((x) => x.name)).toEqual(['tools']);
    expect(diagnostics.map((d) => d.code)).toEqual(['SPACE_EXTENSION_NOT_READ']);
  });

  it('erases its copies when the person signs out of that server', async () => {
    const cacheDir = await tmpDir();
    for (const at of [SERVER, 'https://other.example']) {
      const client = new SpaceClient({
        fetch: (url) => server(String(url).replace(at, SERVER)),
        servers: [at],
        cacheDir,
      });
      await client.files({ ...quote, server: at });
    }
    const left = async () => (await readdir(path.join(cacheDir, 'spaces'))).length;
    expect(await left()).toBe(2);
    await forgetSpaces(cacheDir, `${SERVER}/`);
    expect(await left()).toBe(1);
  });

  it('keeps the last versions only', async () => {
    const ctx = await project();
    for (let i = 0; i < 5; i++) {
      offered.get(12)!.files['notes.md'] = `Version ${i}\n`;
      await ctx.spaces!.files(quote);
      await new Promise((go) => setTimeout(go, 5));
    }
    const all = (await listTree(path.join(ctx.git.cacheDir, 'spaces'))).filter((f) => f.endsWith('.json'));
    expect(all).toHaveLength(3);
    expect(await ctx.spaces!.kept(quote, fingerprint(offered.get(12)!.files))).toBeDefined();
    expect(await ctx.spaces!.kept(quote, '../../../etc/passwd')).toBeUndefined();
  });
});

describe('what a private space accepts from the public catalog', () => {
  const limit = (rule: SpaceLimit['rule'], ...accepted: string[]): SpaceLimit => ({
    space: 'acme-1234',
    name: 'Acme',
    rule,
    accepted,
  });
  const refused = async (p: Promise<unknown>): Promise<string[]> =>
    p.then(
      () => [],
      (e: AhubError) => {
        expect([e.code, e.message]).toEqual(['NOT_ACCEPTED', expect.stringContaining('"Acme"')]);
        return (e.details as { refused: Array<{ package: string }> }).refused.map((r) => r.package);
      },
    );
  let mirrors: Record<string, string>;
  const PDF = 'github.com/acme/skills/pdf';
  const DOCX = 'github.com/acme/skills/docx';
  let repo: string;
  beforeEach(async () => {
    repo = (
      await gitRepo({
        'pdf/SKILL.md': skill('pdf'),
        'docx/apm.yml': 'name: docx\nversion: 1.0.0\ndependencies:\n  apm:\n    - acme/fonts\n',
        'docx/.apm/skills/docx/SKILL.md': skill('docx'),
      })
    ).dir;
    mirrors = {
      'github.com/acme/skills': repo,
      'github.com/acme/fonts': (await gitRepo({ 'SKILL.md': skill('fonts') })).dir,
    };
  });
  const limited = async (...limits: SpaceLimit[]) => ({ ...(await project(mirrors)), limits });
  const asks = (...deps: string[]) => ({ add: deps.map((d) => parseDepString(d)), initName: 'x' });

  it('compares the place of a package, whatever the way it is written', () => {
    const l = [limit('accepted', 'acme/skills/pdf', 'https://git.example.com:8443/team/tools.git')];
    const no = (dep: string) => refusedBy(parseDepString(dep), l) !== undefined;
    for (const same of [
      'acme/skills/pdf',
      'ACME/Skills/pdf#v2',
      'https://github.com/acme/skills.git/pdf',
      'git@github.com:acme/skills/pdf',
      'https://git.example.com:8443/team/tools',
      './anything',
      'space:hub.example.com/other/3',
    ])
      expect(no(same), same).toBe(false);
    for (const other of [
      'acme/skills',
      'acme/skills/PDF',
      'acme/skills/pdf/more',
      'acme/skills/docx',
      'evil/skills/pdf',
      'gitlab.com/acme/skills/pdf',
      'https://git.example.com/team/tools',
      'https://git.example.com:8443/team/Tools',
    ])
      expect(no(other), other).toBe(true);
    expect(refusedBy(parseDepString('acme/skills/pdf'), [limit('nothing', 'acme/skills/pdf')])).toBeDefined();
    expect(refusedBy(parseDepString('acme/skills/pdf'), [])).toBeUndefined();
    // In several spaces: each must agree.
    expect(refusedBy(parseDepString('acme/skills/pdf'), [...l, limit('accepted')])).toBeDefined();
  });

  it('refuses what is not accepted, all at once and before reading it', async () => {
    const ctx = await limited(limit('accepted', 'acme/skills/pdf'));
    mirrors['github.com/acme/skills'] = '/nowhere';
    ctx.git.mirrors = mirrors;
    expect(
      await refused(prepareInstall(ctx, asks('acme/skills/docx', 'acme/unknown', 'gitlab.com/a/b'))),
    ).toEqual([DOCX, 'github.com/acme/unknown', 'gitlab.com/a/b']);
    expect([await files(ctx), existsSync(ctx.manifestPath)]).toEqual([[], false]);
    ctx.git.mirrors = { ...mirrors, 'github.com/acme/skills': repo };
    expect(await refused(install(ctx, asks('acme/skills/pdf')))).toEqual([]);
    const none = await limited(limit('nothing', 'acme/skills/pdf'));
    expect(await refused(prepareInstall(none, asks('acme/skills/pdf')))).toEqual([PDF]);
    // Its own extensions are not of the public catalog.
    expect(await refused(install(none, add()))).toEqual([]);
  });

  it('lets in what an accepted package brings, or an extension of the space', async () => {
    const ctx = await limited(limit('accepted', 'acme/skills/docx'));
    const { prepared } = await install(ctx, asks('acme/skills/docx'));
    expect(prepared.packages.map((p) => p.name)).toEqual(['docx', 'fonts']);
    expect(await refused(prepareInstall(ctx, asks('acme/fonts')))).toEqual(['github.com/acme/fonts']);
    offered.set(13, {
      name: 'pack',
      commit: C1,
      files: {
        'apm.yml': 'name: pack\nversion: 1.0.0\ndependencies:\n  apm:\n    - acme/fonts\n',
        '.apm/skills/a/SKILL.md': skill('a'),
      },
    });
    const own = await limited(limit('nothing'));
    expect((await prepareInstall(own, add({ ...quote, extension: 13 }))).packages).toHaveLength(2);
  });

  it('cannot be avoided by a folder, a manifest written by hand or another list', async () => {
    const ctx = await limited(limit('accepted', 'acme/skills/pdf'));
    const manifest = (block: string, dep: string) =>
      `name: x\nversion: 1.0.0\n${block}:\n  apm:\n    - ${dep}\n`;
    await writeTree(ctx.root, {
      'mine/apm.yml': manifest('dependencies', './inner'),
      'mine/.apm/skills/a/SKILL.md': skill('a'),
      'mine/inner/apm.yml': manifest('dependencies', 'acme/skills/docx'),
      'mine/inner/.apm/skills/b/SKILL.md': skill('b'),
    });
    expect(await refused(prepareInstall(ctx, asks('./mine')))).toEqual([DOCX]);
    for (const block of ['dependencies', 'devDependencies']) {
      await writeFile(ctx.manifestPath, manifest(block, 'acme/skills/docx'));
      expect(await refused(prepareInstall(ctx))).toEqual([DOCX]);
    }
  });

  it('leaves alone what is already installed, without updating it or giving it to other tools', async () => {
    const ctx = await limited();
    await install(ctx, asks('acme/skills/docx', 'acme/skills/pdf'));
    const before = await files(ctx);
    await commit(mirrors['github.com/acme/fonts']!, { 'SKILL.md': skill('fonts', 'New.') });
    await commit(repo, {
      'docx/.apm/skills/docx/SKILL.md': skill('docx', 'New.'),
      'pdf/SKILL.md': skill('pdf', 'New.'),
    });
    ctx.limits = [limit('accepted', 'acme/skills/pdf')];

    expect((await prepareInstall(ctx)).packages.map((p) => p.change)).toEqual([
      'unchanged',
      'unchanged',
      'unchanged',
    ]);
    expect(await refused(install(ctx, add()))).toEqual([]);
    const { prepared } = await install(ctx, { update: 'all' });
    expect(prepared.packages.filter((p) => p.change === 'updated').map((p) => p.name)).toEqual(['pdf']);
    expect(prepared.diagnostics.filter((d) => d.code === 'UPDATE_NOT_ACCEPTED')).toHaveLength(1);
    expect((await listOutdated(ctx)).map((x) => [x.name, x.outdated, x.refused?.space])).toEqual([
      ['docx', false, 'acme-1234'],
      ['pdf', false, undefined],
      ['quote', false, undefined],
    ]);

    // Named: refused, rather than silently left as it is.
    expect(await refused(prepareInstall(ctx, { update: ['docx'] }))).toEqual([DOCX]);
    expect(await refused(prepareInstall(ctx, asks('acme/skills/docx')))).toEqual([DOCX]);
    const copy = await planCopy(ctx, { from: 'claude', to: ['codex'], skills: ['docx'] });
    expect(await refused(prepareInstall(ctx, copy.request))).toEqual([DOCX]);
    // Every tool of the project: the others gain it, this one stays as it is.
    const more = await install(ctx, { targets: ['claude', 'codex'] });
    expect(more.prepared.diagnostics.map((d) => d.code)).toContain('TARGET_NOT_ACCEPTED');
    const after = await files(ctx);
    expect(after.filter((f) => f.startsWith('.agents/')).map((f) => f.split('/')[2])).toEqual(
      expect.arrayContaining(['pdf', 'quote']),
    );
    expect(after.some((f) => /^\.agents\/skills\/(docx|fonts)/.test(f))).toBe(false);
    for (const f of before) expect(after).toContain(f);

    // Taken off the disk, it does not come back; taken off the project, it goes.
    await rm(path.join(ctx.root, '.claude/skills/docx/SKILL.md'));
    expect(await refused(prepareInstall(ctx))).toEqual([DOCX]);
    await install(ctx, { remove: ['docx'] });
    expect((await loadManifest(ctx))!.manifest.apm.map(depIdentity)).not.toContain(DOCX);
  });
});

describe('the spaces of a person', () => {
  const serve =
    (spaces: unknown, catalogs: Record<string, unknown> = {}): typeof fetch =>
    async (input) => {
      const { pathname } = new URL(String(input));
      asked.push(pathname);
      if (pathname === '/api/v1/spaces')
        return spaces instanceof Response ? spaces.clone() : answer(200, { items: spaces });
      const found = catalogs[pathname.split('/')[4]!];
      return found ? answer(200, found) : answer(404, {});
    };
  const space = (slug: string, publicCatalog?: unknown) => ({
    slug,
    name: slug.toUpperCase(),
    role: 'member',
    publicCatalog,
  });

  it('are read with the rule of each, and what it accepts', async () => {
    const mine = await loadSpaces(
      `${SERVER}/`,
      serve(
        [
          space('a', 'everything'),
          space('b', 'accepted'),
          space('c', 'nothing'),
          space('left', 'accepted'),
          space('old'),
        ],
        {
          b: {
            rule: 'accepted',
            accepted: [
              { source: 'acme/skills/pdf', packs: [{ slug: 'office', selected: false }] },
              { source: 3 },
            ],
          },
        },
      ),
    );
    expect(mine.map((s) => [s.space, s.rule])).toEqual([
      ['a', 'everything'],
      ['b', 'accepted'],
      ['c', 'nothing'],
      ['old', 'everything'],
    ]);
    expect(limitsOf(mine)).toEqual([
      { space: 'b', name: 'B', rule: 'accepted', accepted: ['acme/skills/pdf'] },
      { space: 'c', name: 'C', rule: 'nothing', accepted: [] },
    ]);
    expect(mine[1]!.accepted[0]!.packs).toEqual([{ name: 'office', selected: false }]);
    expect(asked.filter((p) => p.endsWith('/catalog'))).toHaveLength(2);
  });

  it('are never wider than what the server says, nor empty because it does not answer', async () => {
    const [odd] = await loadSpaces(SERVER, serve([space('a', 'some-new-rule')]));
    expect(odd!.rule satisfies CatalogRule).toBe('nothing');
    expect(await loadSpaces(SERVER, serve(answer(404, {})))).toEqual([] satisfies PersonSpace[]);
    expect(await code(loadSpaces(SERVER, serve(answer(401, {}))))).toBe('AUTH_REQUIRED');
    expect(await code(loadSpaces(SERVER, serve(answer(503, {}))))).toBe('REGISTRY_FAILED');
    const offline: typeof fetch = async () => {
      throw new Error('offline');
    };
    expect(await code(loadSpaces(SERVER, offline))).toBe('REGISTRY_FAILED');
  });
});
