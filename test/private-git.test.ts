import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  type AhubError,
  applyInstall,
  depIdentity,
  git,
  inspectPackage,
  lsRemote,
  parseDepString,
  prepareInstall,
  settleRepository,
} from '../src/index.js';
import { cleanupTmp, demoPackage, gitRepo, testContext, tmpDir, writeTree } from './helpers.js';

/** A git host with one private repository in a subgroup: `/acme/team/ai/skills.git`, for camille only. */
const PLACE = '/acme/team/ai/skills.git';
const GOOD = `Basic ${Buffer.from('camille:s3cret').toString('base64')}`;
let server: Server;
let base: string;
let host: string;
let repo: string;
const seen: Array<{ path: string; user: string | undefined }> = [];

function uploadPack(args: string[], protocol: string | undefined, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      ['upload-pack', '--stateless-rpc', ...args, repo],
      {
        encoding: 'buffer',
        maxBuffer: 1 << 26,
        env: {
          ...process.env,
          ...(protocol ? { GIT_PROTOCOL: protocol } : {}),
          GIT_CONFIG_COUNT: '2',
          GIT_CONFIG_KEY_0: 'uploadpack.allowFilter',
          GIT_CONFIG_VALUE_0: 'true',
          GIT_CONFIG_KEY_1: 'uploadpack.allowAnySHA1InWant',
          GIT_CONFIG_VALUE_1: 'true',
        },
      },
      (e, out) => (e ? reject(e) : resolve(out)),
    );
    child.stdin!.on('error', () => {});
    child.stdin!.end(input ?? Buffer.alloc(0));
  });
}

beforeAll(async () => {
  const made = await gitRepo(
    Object.fromEntries(Object.entries(demoPackage()).map(([k, v]) => [`packs/demo/${k}`, v])),
    'v1.0.0',
  );
  repo = path.join(made.dir, '.git');
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url!, 'http://x');
        const auth = req.headers.authorization;
        seen.push({
          path: url.pathname,
          user: auth && Buffer.from(auth.slice(6), 'base64').toString().split(':')[0],
        });
        // Like the real ones: without a sign-in, a missing repository and a private one look the same.
        if (auth !== GOOD) return res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
        if (!url.pathname.startsWith(`${PLACE}/`)) return res.writeHead(404).end('Not Found');
        const protocol = req.headers['git-protocol'] as string | undefined;
        const headers = { 'cache-control': 'no-cache' };
        if (url.pathname.endsWith('/info/refs')) {
          const refs = await uploadPack(['--advertise-refs'], protocol);
          res.writeHead(200, { ...headers, 'content-type': 'application/x-git-upload-pack-advertisement' });
          return res.end(Buffer.concat([Buffer.from('001e# service=git-upload-pack\n0000'), refs]));
        }
        const body = Buffer.concat(chunks);
        const asked = req.headers['content-encoding'] === 'gzip' ? gunzipSync(body) : body;
        const answer = await uploadPack([], protocol, asked);
        res.writeHead(200, { ...headers, 'content-type': 'application/x-git-upload-pack-result' });
        return res.end(answer);
      })().catch((e) => res.writeHead(500).end(String(e)));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  host = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  base = `http://${host}`;
});

afterEach(() => {
  vi.unstubAllEnvs();
  seen.length = 0;
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await cleanupTmp();
});

/** Saves a sign-in the way Git for Windows does: the settings of the whole computer say where it is. */
async function computerWith(saved: string | undefined): Promise<void> {
  const dir = await tmpDir('ahub-computer-');
  const store = path.join(dir, 'saved').replace(/\\/g, '/');
  await writeTree(dir, {
    system: `[credential]\n\thelper = store --file "${store}"\n`,
    user: '',
    saved: saved ? `http://${saved}@${host}\n` : '',
  });
  vi.stubEnv('GIT_CONFIG_SYSTEM', path.join(dir, 'system'));
  vi.stubEnv('GIT_CONFIG_GLOBAL', path.join(dir, 'user'));
}

describe('private repositories', () => {
  it('uses the sign-in that the settings of the whole computer point to', async () => {
    await computerWith('camille:s3cret');
    const refs = await lsRemote(`${base}${PLACE}`);
    expect([...refs.tags.keys()]).toEqual(['v1.0.0']);
  });

  it('without a saved sign-in, invents none, asks nothing and says what to do', async () => {
    await computerWith(undefined);
    const e = (await lsRemote(`${base}${PLACE}`).catch((x: unknown) => x)) as AhubError;
    expect(e.code).toBe('GIT_FAILED');
    expect(e.message).toContain(`git ls-remote ${base}${PLACE}`);
    // Made-up names would count as failed sign-ins, for which a git host can block a computer.
    expect(seen.map((r) => r.user)).toEqual([undefined]);
  });

  it('finds a repository in a subgroup, then writes where it ends', async () => {
    await computerWith('camille:s3cret');
    const ctx = await testContext();
    const ref = parseDepString(`${base}/acme/team/ai/skills/packs/demo`);
    const plan = await prepareInstall(ctx, { initName: 'p', targets: ['claude'], add: [ref] });
    await applyInstall(plan, { yes: true, approveExecutables: true } as never);
    expect(await readFile(ctx.manifestPath, 'utf8')).toContain(
      `- git: ${base}/acme/team/ai/skills.git\n      path: packs/demo`,
    );
    const lock = await readFile(path.join(ctx.root, 'apm.lock.yaml'), 'utf8');
    expect(lock).toContain('repo_url: acme/team/ai/skills\n');
    expect(lock).toContain('virtual_path: packs/demo\n');

    // Installed again from the files it wrote: no more guess to check.
    seen.length = 0;
    const again = await prepareInstall(ctx, { frozen: true });
    expect(again.packages.map((p) => p.identity)).toEqual([depIdentity(ref)]);
    expect(seen.filter((r) => !r.path.startsWith(PLACE))).toEqual([]);
  });

  it('inspects a package given by the address of its repository in a subgroup', async () => {
    await computerWith('camille:s3cret');
    const info = await inspectPackage(await testContext(), `${base}${PLACE}/packs/demo`);
    expect(info.summary.name).toBe('demo-pack');
  });
});

describe('where a repository ends', () => {
  const none = { cacheDir: '/none' };
  const answering =
    (...known: string[]) =>
    async (url: string): Promise<void> => {
      if (known.includes(url)) return;
      // The refusal of a real git, not a made-up one.
      await git(['ls-remote', '--', path.join(await tmpDir(), 'nothing')]);
    };

  it('asks the host, the usual owner/repo first', async () => {
    for (const [address, url, folder] of [
      [
        'gitlab.com/acme/std/instructions/security',
        'https://gitlab.com/acme/std.git',
        'instructions/security',
      ],
      ['gitlab.com/acme/team/skills/pdf', 'https://gitlab.com/acme/team/skills.git', 'pdf'],
      ['git.example.com/acme/team/ai/skills', 'https://git.example.com/acme/team/ai/skills.git', undefined],
    ] as const) {
      const ref = parseDepString(`${address}#v1`);
      const identity = depIdentity(ref);
      await settleRepository(ref, none, { read: answering(url) });
      expect(ref).toMatchObject({ ref: 'v1' });
      expect(ref.unsure).toBeUndefined();
      expect(ref.virtualPath).toBe(folder);
      expect(`https://${ref.repoUrl}.git`).toBe(url);
      expect(depIdentity(ref)).toBe(identity);
    }
  });

  it('reads it in the lockfile, without the network', async () => {
    const ref = parseDepString('gitlab.com/acme/team/skills/pdf');
    await settleRepository(ref, none, {
      lock: { host: 'gitlab.com', repo_url: 'acme/team/skills', virtual_path: 'pdf' },
      read: () => Promise.reject(new Error('network')),
    });
    expect(ref).toMatchObject({ owner: 'acme/team', repo: 'skills', virtualPath: 'pdf' });
  });

  it('says how to write it when nothing answers, and does not insist on a host that is down', async () => {
    const e = settleRepository(parseDepString('gitlab.com/acme/team/skills'), none, { read: answering() });
    await expect(e).rejects.toThrowError(/write \.git at the end of its name/);
    let asked = 0;
    const down = settleRepository(parseDepString('gitlab.com/acme/team/skills'), none, {
      read: () => Promise.reject(new Error(`down ${++asked}`)),
    });
    await expect(down).rejects.toThrowError('down 1');
  });
});
