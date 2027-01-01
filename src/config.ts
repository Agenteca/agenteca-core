import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { AhubError } from './errors.js';
import { t } from './i18n.js';
import { withoutEnd } from './text.js';

/**
 * Configuration specific to ahub (list of registries). No standard covers
 * this need: documented exception, file `~/.config/ahub/config.json` (XDG).
 */
export interface RegistryConfig {
  name: string;
  url: string;
  /** `server`: Agenteca API; `git`: repository publishing a marketplace.json; `path`: local folder. */
  kind: 'server' | 'git' | 'path';
  /** The official catalog, present without being configured (never written to the file). */
  builtIn?: boolean;
}

export interface AhubConfig {
  registries: RegistryConfig[];
  /** Built-in registries the user removed, so that they do not come back. */
  disabledDefaults?: string[];
  /** `false`: never report installs to the catalogs (`ahub config set install-count off`). */
  installCount?: boolean;
  /** The notice about install counts was shown. */
  installCountNotice?: boolean;
  /** The notice said that failures and removals are counted too: since ahub 0.14. */
  installOutcomeNotice?: boolean;
}

/** Name of the official catalog, available with no configuration. */
export const DEFAULT_REGISTRY_NAME = 'agenteca';
/** Address of the official catalog. `AHUB_DEFAULT_REGISTRY` replaces it; an empty value turns it off. */
export const DEFAULT_REGISTRY_URL = 'https://agenteca.org';

export function defaultRegistryUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const url = env.AHUB_DEFAULT_REGISTRY ?? DEFAULT_REGISTRY_URL;
  return url.trim() ? withoutEnd(url.trim(), '/') : undefined;
}

const sameUrl = (a: string, b: string) =>
  withoutEnd(a, '/').toLowerCase() === withoutEnd(b, '/').toLowerCase();

/**
 * Registries in use: the configured ones, with the official catalog first unless the user removed
 * it, turned it off, or configured a registry of the same name or address.
 */
export function effectiveRegistries(
  config: AhubConfig,
  env: NodeJS.ProcessEnv = process.env,
): RegistryConfig[] {
  const url = defaultRegistryUrl(env);
  if (!url || config.disabledDefaults?.includes(DEFAULT_REGISTRY_NAME)) return config.registries;
  if (config.registries.some((r) => r.name === DEFAULT_REGISTRY_NAME || sameUrl(r.url, url)))
    return config.registries;
  return [{ name: DEFAULT_REGISTRY_NAME, url, kind: 'server', builtIn: true }, ...config.registries];
}

/** Whether `url` is the address of the official catalog. */
export function isDefaultRegistryUrl(url: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const def = defaultRegistryUrl(env);
  return def !== undefined && sameUrl(url, def);
}

export function configPath(env: NodeJS.ProcessEnv = process.env): string {
  if (env.AHUB_CONFIG) return env.AHUB_CONFIG;
  const base = env.XDG_CONFIG_HOME || path.join(env.AHUB_HOME || os.homedir(), '.config');
  return path.join(base, 'ahub', 'config.json');
}

export async function loadConfig(env: NodeJS.ProcessEnv = process.env): Promise<AhubConfig> {
  const file = configPath(env);
  if (!existsSync(file)) return { registries: [] };
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as Partial<AhubConfig>;
    const config: AhubConfig = {
      registries: (Array.isArray(data.registries) ? data.registries : []).filter((r) => !r.builtIn),
    };
    if (Array.isArray(data.disabledDefaults) && data.disabledDefaults.length > 0)
      config.disabledDefaults = data.disabledDefaults.map(String);
    if (data.installCount === false) config.installCount = false;
    if (data.installCountNotice === true) config.installCountNotice = true;
    if (data.installOutcomeNotice === true) config.installOutcomeNotice = true;
    return config;
  } catch {
    throw new AhubError('USAGE', t('unreadable configuration: {0}', [file]));
  }
}

export async function saveConfig(config: AhubConfig, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const file = configPath(env);
  await mkdir(path.dirname(file), { recursive: true });
  const out: AhubConfig = { registries: config.registries.filter((r) => !r.builtIn) };
  if (config.disabledDefaults?.length) out.disabledDefaults = config.disabledDefaults;
  if (config.installCount === false) out.installCount = false;
  if (config.installCountNotice) out.installCountNotice = true;
  if (config.installOutcomeNotice) out.installOutcomeNotice = true;
  await writeFile(file, JSON.stringify(out, null, 2) + '\n');
}

/** Infers the registry type from a URL or a path. */
export function inferRegistryKind(url: string): RegistryConfig['kind'] {
  if (/^(\.{1,2}(\/|$)|\/|~\/)/.test(url)) return 'path';
  if (
    /^https?:\/\//.test(url) &&
    !/\.git$/.test(url) &&
    !/^https?:\/\/(github\.com|gitlab\.com|bitbucket\.org)\//.test(url)
  )
    return 'server';
  return 'git';
}

export function registryNameFromUrl(url: string): string {
  const cleaned = withoutEnd(url.replace(/\.git$/, '').split(/[#?]/, 1)[0]!, '/');
  const last = cleaned.split(/[/:]/).filter(Boolean).pop() ?? 'registre';
  const name = last
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+/, '');
  return withoutEnd(name, '-') || 'registre';
}
