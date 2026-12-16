import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** Settings come from the process environment first, then the profile's env file. */
export type Settings = Record<string, string>;

export interface ConfigLocation {
  /** Directory holding one `<profile>.env` file per machine profile. Never inside the repo. */
  dir: string;
  profile: string;
  file: string;
}

export const DEFAULT_PROFILE = 'studio';

export function configLocation(env: NodeJS.ProcessEnv, profileFlag?: string): ConfigLocation {
  const dir = env.FSA_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'fsa');
  const profile = profileFlag || env.FSA_PROFILE || DEFAULT_PROFILE;
  if (!/^[a-z][a-z0-9-]*$/.test(profile)) {
    throw new Error(`Profile names use lowercase letters, digits and dashes: "${profile}"`);
  }
  return { dir, profile, file: join(dir, `${profile}.env`) };
}

/**
 * Parses KEY=VALUE lines. Blank lines and lines starting with # are skipped; a value may be
 * wrapped in single or double quotes. No variable expansion, so a value is exactly what's written.
 */
export function parseEnvFile(text: string): Settings {
  const out: Settings = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim().replace(/^export\s+/, '');
    let value = line.slice(eq + 1).trim();
    if (value.length >= 2 && (value[0] === '"' || value[0] === "'") && value.at(-1) === value[0]) {
      value = value.slice(1, -1);
    }
    out[key] = value;
  }
  return out;
}

/** The profile's env file under the process environment: a variable set in the shell wins. */
export async function loadSettings(loc: ConfigLocation, env: NodeJS.ProcessEnv): Promise<{ settings: Settings; fileFound: boolean }> {
  let fromFile: Settings = {};
  let fileFound = false;
  try {
    fromFile = parseEnvFile(await readFile(loc.file, 'utf8'));
    fileFound = true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  const fromEnv: Settings = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined) fromEnv[k] = v;
  return { settings: { ...fromFile, ...fromEnv }, fileFound };
}
