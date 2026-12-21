import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { ManifestFile, parseDepString, parseYamlSafe } from '../src/index.js';
import { officialSchema } from './helpers.js';

const ajv = new Ajv2020({ strict: false, allErrors: true });
const validateManifest = ajv.compile(officialSchema('manifest-v0.1.48.schema.json'));

describe('manifeste apm.yml (spec §4)', () => {
  it('lit un manifeste minimal', () => {
    const m = ManifestFile.parse('name: demo\nversion: 1.0.0\n').manifest;
    expect(m).toMatchObject({ name: 'demo', version: '1.0.0', apm: [], mcp: [] });
  });

  it('keeps the version as a string even if it looks like a number', () => {
    const m = ManifestFile.parse('name: demo\nversion: 1.0\n').manifest;
    expect(m.version).toBe('1.0');
    expect(m.diagnostics.map((d) => d.code)).toContain('VERSION_NOT_SEMVER');
  });

  it('refuses non-conforming documents', () => {
    expect(() => ManifestFile.parse('- a\n- b\n')).toThrowError(/YAML mapping/);
    expect(() => ManifestFile.parse('version: 1.0.0\n')).toThrowError(/name/);
    expect(() => ManifestFile.parse('name: x\n')).toThrowError(/version/);
    expect(() =>
      ManifestFile.parse('name: x\nversion: 1.0.0\ntarget: claude\ntargets: [codex]\n'),
    ).toThrowError(/mutually exclusive/);
    expect(() => ManifestFile.parse('name: x\nversion: 1.0.0\ntargets: [emacs]\n')).toThrowError(
      /unknown target/,
    );
  });

  it('applies the safe YAML subset (req-mf-020)', () => {
    expect(() => ManifestFile.parse('name: &a x\nversion: 1.0.0\nauthor: *a\n')).toThrowError(
      /anchors|aliases/,
    );
    expect(() => ManifestFile.parse('name: !custom x\nversion: 1.0.0\n')).toThrowError(/tag/);
    // Pas de coercition octale YAML 1.1.
    expect((parseYamlSafe('mode: 0777\n', 't.yml') as { mode: unknown }).mode).toBe(777);
  });

  it('normalises target aliases (vscode → copilot)', () => {
    expect(
      ManifestFile.parse('name: x\nversion: 1.0.0\ntarget: [vscode, claude]\n').manifest.targets,
    ).toEqual(['copilot', 'claude']);
  });

  it('validates self-defined MCP servers (req-mf-012)', () => {
    const base = 'name: x\nversion: 1.0.0\ndependencies:\n  mcp:\n';
    expect(() => ManifestFile.parse(`${base}    - {name: s, registry: false}\n`)).toThrowError(/transport/);
    expect(() =>
      ManifestFile.parse(`${base}    - {name: s, registry: false, transport: stdio}\n`),
    ).toThrowError(/command/);
    expect(() =>
      ManifestFile.parse(`${base}    - {name: s, registry: false, transport: http}\n`),
    ).toThrowError(/url/);
    expect(() =>
      ManifestFile.parse(`${base}    - {name: s, registry: false, transport: stdio, command: "my bin"}\n`),
    ).toThrowError(/spaces/);
    const ok = ManifestFile.parse(
      `${base}    - {name: s, registry: false, transport: stdio, command: "my bin", args: []}\n`,
    ).manifest;
    expect(ok.mcp[0]).toMatchObject({ name: 's', command: 'my bin', args: [] });
  });

  it('preserves comments, unknown keys and extensions when rewriting (req-mf-006, req-ext-001)', () => {
    const src = [
      '# en-tête à conserver',
      'name: demo',
      'version: 1.0.0',
      'future_key: {a: 1}',
      'x-vendor-thing: keep',
      'dependencies:',
      '  apm:',
      '    - acme/one#v1 # épinglé',
      '  mcp: []',
      '',
    ].join('\n');
    const mf = ManifestFile.parse(src);
    expect(mf.setApmDependency(parseDepString('https://github.com/acme/two.git#^2.0.0'))).toBe(false);
    const out = mf.toString();
    expect(out).toContain('# en-tête à conserver');
    expect(out).toContain('future_key');
    expect(out).toContain('x-vendor-thing: keep');
    expect(out).toContain('acme/one#v1 # épinglé');
    expect(out).toContain('acme/two#^2.0.0');
    const again = ManifestFile.parse(out);
    expect(again.manifest.apm).toHaveLength(2);
    expect(again.setApmDependency(parseDepString('acme/two#^3.0.0'))).toBe(true);
    expect(again.removeApmDependency('github.com/acme/one')).toBe(true);
    expect(again.toString()).not.toContain('acme/one');
    expect(again.toString()).toContain('acme/two#^3.0.0');
  });

  it('finds a dependency by short name', () => {
    const mf = ManifestFile.parse(
      'name: x\nversion: 1.0.0\ndependencies:\n  apm:\n    - acme/one\n    - other/two/sub/pkg\n',
    );
    expect(mf.findDependency('one')?.repo).toBe('one');
    expect(mf.findDependency('acme/one')?.repo).toBe('one');
    expect(mf.findDependency('pkg')?.repo).toBe('two');
    expect(mf.findDependency('absent')).toBeUndefined();
    const local = ManifestFile.parse(
      'name: x\nversion: 1.0.0\ndependencies:\n  apm:\n    - ./pkgs/local-pkg\n',
    );
    expect(local.findDependency('local-pkg')?.localPath).toBe('./pkgs/local-pkg');
    expect(local.findDependency('./pkgs/local-pkg')?.kind).toBe('local');
  });

  it('produces manifests accepted by the official OpenAPM schema', () => {
    const mf = ManifestFile.create({ name: 'demo', targets: ['claude', 'codex'] });
    mf.setApmDependency(parseDepString('acme/one#^1.0.0'));
    mf.setApmDependency(parseDepString('./local/pkg'));
    const js = parseYamlSafe(mf.toString(), 'apm.yml');
    expect(validateManifest(js), JSON.stringify(validateManifest.errors)).toBe(true);
  });

  it('declares the target tools before the dependencies, in place of target:', () => {
    const mf = ManifestFile.parse(
      '# project\nname: p\nversion: 1.0.0\ntarget: claude\ndependencies:\n  apm: []\n',
    );
    mf.setTargets(['claude', 'cursor']);
    expect(mf.toString()).toBe(
      '# project\nname: p\nversion: 1.0.0\ntargets:\n  - claude\n  - cursor\ndependencies:\n  apm: []\n',
    );
    mf.setTargets(['codex']);
    expect(ManifestFile.parse(mf.toString()).manifest.targets).toEqual(['codex']);
    expect(mf.manifest.targets).toEqual(['codex']);
  });
});
