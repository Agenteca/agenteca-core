/**
 * Anonymous install counts. After installing or updating packages, ahub tells the Agenteca
 * catalog that lists each of them its name, version and target tool, so that the catalog can show
 * how often it is installed. It also tells when an installation failed, with a reason taken from a
 * short list, and when a package is removed. Nothing else is sent: no identifier, no error message,
 * nothing about the project.
 * Turned off by `ahub config set install-count off`, `DO_NOT_TRACK`, or in continuous integration.
 */
import type { AhubConfig, RegistryConfig } from './config.js';
import { depIdentity, parseDepString } from './depref.js';
import { loadCatalog, type RegistryContext } from './registry.js';
import { withoutEnd } from './text.js';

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

/** From a private space or from this computer: no catalog lists it, and none is asked about it. */
const isPrivate = (identity: string): boolean => /^(space|local):/i.test(identity);
const sameIdentity = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * Finds, among the Agenteca catalogs in use (`server` registries), the one that lists each
 * package. Only those catalogs will hear about it: a package found nowhere is not reported.
 */
async function listed<P extends { identity: string }>(
  registries: RegistryConfig[],
  packages: P[],
  ctx: RegistryContext,
): Promise<Array<{ pkg: P; registry: string; name: string }>> {
  const out: Array<{ pkg: P; registry: string; name: string }> = [];
  const pending = packages.filter((p) => !isPrivate(p.identity));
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
      out.push({ pkg, registry: reg.name, name: entry.name });
    }
  }
  return out;
}

/** The installs to report, with the name that a catalog gives to each package. */
export async function matchInstalls(
  registries: RegistryConfig[],
  packages: CountedPackage[],
  ctx: RegistryContext,
): Promise<InstallReport[]> {
  const found = await listed(
    registries,
    packages.filter((p) => p.targets.length > 0),
    ctx,
  );
  return found.flatMap(({ pkg, registry, name }) =>
    pkg.targets.map((tool) => ({
      registry,
      name,
      ...(pkg.version ? { version: pkg.version } : {}),
      tool,
    })),
  );
}

/** Why an installation failed: what a catalog is told, and nothing else. Never the message of the error. */
export const FAILURE_REASONS = [
  'unreachable',
  'not-found',
  'invalid',
  'security',
  'conflict',
  'unsupported',
  'internal',
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

/**
 * The reason a catalog is told for an error; nothing when the package is not at fault: a wrong command,
 * an agreement that was not given, a sign-in, the rules of a private space.
 */
export function failureReason(code: string): FailureReason | undefined {
  switch (code) {
    case 'GIT_FAILED':
      return 'unreachable';
    case 'RESOLUTION_FAILED':
    case 'NOT_FOUND':
      return 'not-found';
    case 'PACKAGE_INVALID':
      return 'invalid';
    case 'SCAN_BLOCKED':
      return 'security';
    case 'CONFLICT':
    case 'FILE_MODIFIED':
      return 'conflict';
    case 'UNSUPPORTED':
      return 'unsupported';
    case 'INTERNAL':
      return 'internal';
    default:
      return undefined;
  }
}

/** An installation that failed (with a `reason`), or a package that was removed (without). */
export interface OutcomeReport {
  registry: string;
  /** Name of the package in that catalog. */
  name: string;
  version?: string;
  /** Unknown when the installation failed before the tools were chosen. */
  tool?: string;
  reason?: FailureReason;
}

/** The failures and the removals to report, with the name that a catalog gives to each package. */
export async function matchOutcomes(
  registries: RegistryConfig[],
  packages: Array<CountedPackage & { reason?: FailureReason }>,
  ctx: RegistryContext,
): Promise<OutcomeReport[]> {
  return (await listed(registries, packages, ctx)).flatMap(({ pkg, registry, name }) =>
    (pkg.targets.length > 0 ? pkg.targets : [undefined]).map((tool) => ({
      registry,
      name,
      ...(pkg.version ? { version: pkg.version } : {}),
      ...(tool ? { tool } : {}),
      ...(pkg.reason ? { reason: pkg.reason } : {}),
    })),
  );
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
  return post(registries, reports, 'installs', opts.fetch, (batch) => ({
    installs: batch.map(({ registry: _, ...item }) => item),
  }));
}

/**
 * Sends the failures and the removals (`POST /api/v1/outcomes`), under the same rules. It is another
 * address than the one of the installs: a server that does not know it answers 404 and counts nothing,
 * where it would have taken a failure for an install.
 */
export async function sendOutcomes(
  registries: RegistryConfig[],
  reports: OutcomeReport[],
  opts: { fetch?: typeof fetch } = {},
): Promise<number> {
  return post(registries, reports, 'outcomes', opts.fetch, (batch) => ({
    outcomes: batch.map(({ registry: _, ...item }) => item),
  }));
}

async function post<R extends { registry: string }>(
  registries: RegistryConfig[],
  reports: R[],
  route: string,
  doFetch: typeof fetch = fetch,
  body: (batch: R[]) => unknown,
): Promise<number> {
  let sent = 0;
  for (const reg of registries) {
    const items = reports.filter((r) => r.registry === reg.name);
    if (reg.kind !== 'server' || items.length === 0) continue;
    for (let i = 0; i < items.length; i += 50) {
      const batch = items.slice(i, i + 50);
      try {
        const res = await doFetch(`${withoutEnd(reg.url, '/')}/api/v1/${route}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body(batch)),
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
