import { chmod, mkdir, writeFile } from 'node:fs/promises';

import type { ConfigLocation } from '../config.js';
import { type Profile, SETTING_KEYS } from '../profiles.js';

export function envTemplate(profile: Profile): string {
  const lines = [`# fsa settings for the "${profile.name}" profile. Keep this file private (mode 600); never commit it.`, ''];
  for (const s of SETTING_KEYS) {
    lines.push(`# ${s.note}`, `${s.key}=${s.example ?? ''}`, '');
  }
  return lines.join('\n');
}

/**
 * Creates the settings directory (mode 700) and the profile's env file (mode 600) from a template.
 * An existing file is never overwritten. Returns the exit code.
 */
export async function install(profile: Profile, loc: ConfigLocation, print: (line: string) => void): Promise<number> {
  await mkdir(loc.dir, { recursive: true, mode: 0o700 });
  await chmod(loc.dir, 0o700);
  try {
    await writeFile(loc.file, envTemplate(profile), { flag: 'wx', mode: 0o600 });
    print(`Wrote ${loc.file}. Fill in its values, then run \`fsa doctor\`.`);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    await chmod(loc.file, 0o600);
    print(`${loc.file} already exists; left as it is (mode set to 600).`);
  }
  return 0;
}
