import type { ConfigLocation, Settings } from '../config.js';
import type { Profile } from '../profiles.js';
import { type CheckDeps, type CheckResult, checkModelsConfig, runChecks } from '../checks.js';

const MARK: Record<CheckResult['status'], string> = { pass: 'ok  ', warn: 'warn', fail: 'FAIL' };

/** Prints one line per check; returns the exit code (1 when any check fails). */
export async function doctor(
  profile: Profile,
  loc: ConfigLocation,
  settings: Settings,
  fileFound: boolean,
  deps: CheckDeps,
  print: (line: string) => void,
): Promise<number> {
  print(`fsa doctor: profile "${profile.name}" (${profile.description})`);
  print(fileFound ? `settings: ${loc.file}` : `settings: ${loc.file} not found; using the environment only (run \`fsa install\`)`);
  const results = [...(await runChecks(profile, settings, deps)), await checkModelsConfig(loc.dir)];
  for (const r of results) print(`  ${MARK[r.status]}  ${r.name}: ${r.detail}`);
  const failed = results.filter((r) => r.status === 'fail').length;
  print(failed ? `${failed} check(s) failed.` : 'All required checks passed.');
  return failed ? 1 : 0;
}
