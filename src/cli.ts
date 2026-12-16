import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { configLocation, loadSettings } from './config.js';
import { getProfile } from './profiles.js';
import { realDeps } from './checks.js';
import { doctor } from './commands/doctor.js';
import { install } from './commands/install.js';
import { run } from './commands/run.js';

const USAGE = `Usage: fsa <command> [--profile <name>]

Commands:
  install         Create this machine's settings file from a template
  doctor          Check this machine is ready for its profile
  run <graph>     Run a pipeline graph (lists the graphs when none is named)

Settings: ~/.config/fsa/<profile>.env (or FSA_CONFIG_DIR); the profile defaults to "studio" (or FSA_PROFILE).
Variables set in the shell override the file.`;

export async function main(argv: string[], print: (line: string) => void = console.log): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: { profile: { type: 'string' }, help: { type: 'boolean', short: 'h' } },
    });
  } catch (err) {
    print((err as Error).message);
    print(USAGE);
    return 2;
  }
  const [command, ...rest] = parsed.positionals;
  if (parsed.values.help || !command) {
    print(USAGE);
    return parsed.values.help ? 0 : 2;
  }

  try {
    const loc = configLocation(process.env, parsed.values.profile);
    const profile = getProfile(loc.profile);
    switch (command) {
      case 'install':
        return await install(profile, loc, print);
      case 'doctor': {
        const { settings, fileFound } = await loadSettings(loc, process.env);
        return await doctor(profile, loc, settings, fileFound, realDeps, print);
      }
      case 'run': {
        const { settings } = await loadSettings(loc, process.env);
        return await run(rest[0], rest.slice(1), settings, print);
      }
      default:
        print(`Unknown command "${command}".`);
        print(USAGE);
        return 2;
    }
  } catch (err) {
    print(`fsa: ${(err as Error).message}`);
    return 1;
  }
}

// Run directly (`tsx src/cli.ts`); bin/fsa.js imports main() from the build instead.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
