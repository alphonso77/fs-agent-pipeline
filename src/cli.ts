import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { configLocation, loadSettings } from './config.js';
import { getProfile } from './profiles.js';
import { realDeps } from './checks.js';
import { doctor } from './commands/doctor.js';
import { install } from './commands/install.js';
import { run } from './commands/run.js';
import { checklist, checklistVerify, realChecklistDeps } from './commands/checklist.js';
import { REVIEW_GRAPH } from './review/command.js';
import { BENCHMARK_GRAPH } from './benchmark/command.js';
import { CODING_BENCHMARK_GRAPH } from './benchmark/coding-command.js';
import { TRIAGE_CI_GRAPH } from './ci/command.js';
import { realPidAlive, withGuard } from './models/guard.js';
import { residentRestorer, stateDir } from './models/index.js';

/** The graphs `fsa run` can start. */
const GRAPHS = { review: REVIEW_GRAPH, benchmark: BENCHMARK_GRAPH, 'coding-benchmark': CODING_BENCHMARK_GRAPH, 'triage-ci': TRIAGE_CI_GRAPH };

const USAGE = `Usage: fsa <command> [--profile <name>]

Commands:
  install         Create this machine's settings file from a template
  doctor          Check this machine is ready for its profile
  run <graph>     Run a pipeline graph (lists the graphs when none is named)
                  run review [--repo <dir>] [--base <ref> | --diff <file> --head <ref>] [--story <file>] [--ci <file> | --ci-run <id>] [--label <name>]
                  run triage-ci (--run <CI run id> [--repo <dir>] | --log <file>)
                  run benchmark --cases <file> --setups <file> --label <name> [--repo <dir>] [--only <setup>]
                  run coding-benchmark --cases <file> --setups <file> --label <name> --grader <command> [--repo <dir>]
  checklist       List the review rules a change touches, from the repo's agents/checklist.json
                  [--repo <dir>] [--base <ref> | --diff <file or ->] [--json]
  checklist verify  Run the checklist's own examples [--repo <dir>]

Settings: ~/.config/fsa/<profile>.env (or FSA_CONFIG_DIR); the profile defaults to "studio" (or FSA_PROFILE).
Variables set in the shell override the file.`;

export async function main(argv: string[], print: (line: string) => void = console.log): Promise<number> {
  // Everything after `run <graph>` belongs to the graph, which parses its own options.
  // --profile is fsa's own option wherever it appears, so it is taken out of the graph's arguments.
  const runAt = argv.indexOf('run');
  const after = runAt !== -1 && runAt + 1 < argv.length && !argv[runAt + 1]!.startsWith('-') ? argv.slice(runAt + 2) : [];
  const graphArgs: string[] = [];
  const profileArgs: string[] = [];
  for (let i = 0; i < after.length; i++) {
    const a = after[i]!;
    if (a === '--profile' && i + 1 < after.length) profileArgs.push(a, after[++i]!);
    else if (a.startsWith('--profile=')) profileArgs.push(a);
    else graphArgs.push(a);
  }
  const ownArgs = after.length ? [...argv.slice(0, runAt + 2), ...profileArgs] : argv;
  let parsed;
  try {
    parsed = parseArgs({
      args: ownArgs,
      allowPositionals: true,
      options: {
        profile: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        repo: { type: 'string' },
        base: { type: 'string' },
        diff: { type: 'string' },
        json: { type: 'boolean' },
      },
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
    // The checklist reads only the repo it is pointed at: no profile or settings needed.
    if (command === 'checklist') {
      const repo = parsed.values.repo ?? process.cwd();
      if (rest[0] === 'verify') return await checklistVerify(repo, print);
      if (rest.length) {
        print(`Unknown checklist subcommand "${rest[0]}".`);
        return 2;
      }
      return await checklist({ repo, base: parsed.values.base, diffFile: parsed.values.diff, json: parsed.values.json }, realChecklistDeps, print);
    }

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
        const ctx = { settings, configDir: loc.dir, print };
        if (!rest[0] || !Object.hasOwn(GRAPHS, rest[0])) return await run(rest[0], [...rest.slice(1), ...graphArgs], ctx, GRAPHS);
        // A graph run keeps the resident local model in place however it ends (killed included).
        const restore = await residentRestorer(settings, loc.dir);
        return await withGuard({ stateDir: stateDir(settings), pid: process.pid, restore, pidAlive: realPidAlive, print }, () =>
          run(rest[0], [...rest.slice(1), ...graphArgs], ctx, GRAPHS),
        );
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
