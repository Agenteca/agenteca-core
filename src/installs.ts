/**
 * Anonymous install counts. After installing or updating packages, ahub tells the Agenteca
 * catalog that lists each of them its name, version and target tool, so that the catalog can show
 * how often it is installed. Nothing else is sent: no identifier, nothing about the project.
 * Turned off by `ahub config set install-count off`, `DO_NOT_TRACK`, or in continuous integration.
 */
import type { AhubConfig, RegistryConfig } from './config.js';
import { depIdentity, parseDepString } from './depref.js';
import { loadCatalog, type RegistryContext } from './registry.js';

/** Why installs are not reported: the user's setting, `DO_NOT_TRACK`, or continuous integration. */
export type InstallCountOff = 'config' | 'do-not-track' | 'ci';

/** Variables set by the usual continuous integration services. */
const CI_VARIABLES = [
  'CI',
  'CONTINUOUS_INTEGRATION',
  'GITHUB_ACTIONS',
  'GITLAB_CI',
  'BUILDKITE',
  'CIRCLECI',
  'TF_BUILD',
  'JENKINS_URL',
  'TEAMCITY_VERSION',
  'BITBUCKET_BUILD_NUMBER',
  'TRAVIS',
];

const isSet = (value: string | undefined): boolean =>
  value !== undefined && value.trim() !== '' && !/^(0|false|no)$/i.test(value.trim());

/** Undefined when installs are reported, otherwise the reason they are not. */
export function installCountOff(
  config: AhubConfig,
  env: NodeJS.ProcessEnv = process.env,
): InstallCountOff | undefined {
  if (config.installCount === false) return 'config';
  if (isSet(env.DO_NOT_TRACK)) return 'do-not-track';
  if (CI_VARIABLES.some((v) => isSet(env[v]))) return 'ci';
  return undefined;
}

/** A package that was just installed or updated. */
export interface CountedPackage {
  /** Identity of its source (`depIdentity`). */
  identity: string;
  version?: string;
  /** Tools it was installed for. */
  targets: string[];
}

export interface InstallReport {
  registry: string;
  /** Name of the package in that catalog. */
  name: string;
  version?: string;
  tool: string;
}

const sameIdentity = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Finds, among the Agenteca catalogs in use (`server` registries), the one that lists each
 * package. Only those catalogs will hear about it: a package found nowhere is not reported.
 */
export async function matchInstalls(
  registries: RegistryConfig[],
  packages: CountedPackage[],
  ctx: RegistryContext,
): Promise<InstallReport[]> {
  const out: InstallReport[] = [];
  const pending = packages.filter((p) => p.targets.length > 0);
  for (const reg of registries.filter((r) => r.kind === 'server')) {
    if (pending.length === 0) break;
    let entries;
    try {
      entries = (await loadCatalog(reg, ctx)).catalog.entries;
    } catch {
      continue;
    }
    for (const pkg of [...pending]) {
      const entry = entries.find((e) => {
        try {
          return sameIdentity(depIdentity(parseDepString(e.source)), pkg.identity);
        } catch {
          return false;
        }
      });
      if (!entry) continue;
      pending.splice(pending.indexOf(pkg), 1);
      for (const tool of pkg.targets)
        out.push({
          registry: reg.name,
          name: entry.name,
          ...(pkg.version ? { version: pkg.version } : {}),
          tool,
        });
    }
  }
  return out;
}

/**
 * Sends the reports to their catalogs (`POST /api/v1/installs`). Never fails: a catalog that does
 * not answer in time is skipped. Returns the number of reports a catalog received.
 */
export async function sendInstalls(
  registries: RegistryConfig[],
  reports: InstallReport[],
  opts: { fetch?: typeof fetch } = {},
): Promise<number> {
  const doFetch = opts.fetch ?? fetch;
  let sent = 0;
  for (const reg of registries) {
    const items = reports.filter((r) => r.registry === reg.name);
    if (reg.kind !== 'server' || items.length === 0) continue;
    for (let i = 0; i < items.length; i += 50) {
      const batch = items.slice(i, i + 50);
      try {
        const res = await doFetch(`${reg.url.replace(/\/+$/, '')}/api/v1/installs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify({
            installs: batch.map(({ name, version, tool }) => ({
              name,
              ...(version ? { version } : {}),
              tool,
            })),
          }),
        });
        if (res.ok) sent += batch.length;
      } catch {
        // Offline or slow catalog: the install itself succeeded, the count is simply lost.
      }
    }
  }
  return sent;
}

/** `fetch` that gives up after `ms` milliseconds in total, from its creation. */
export function fetchWithDeadline(ms: number, base: typeof fetch = fetch): typeof fetch {
  const deadline = AbortSignal.timeout(ms);
  return ((input: string | URL | Request, init?: RequestInit) =>
    base(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline,
    })) as typeof fetch;
}
