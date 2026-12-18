/**
 * A profile says what a machine runs and so what `fsa doctor` requires there. Machine-specific
 * values (addresses, keys) never live here: they come from the profile's env file.
 */
export interface Profile {
  name: string;
  description: string;
  /** Local models through Ollama, which must listen on loopback. */
  needsOllama: boolean;
  /** The Claude API key (cloud models). */
  needsAnthropicKey: boolean;
  /** The audit log database. Optional until the audit log is built. */
  needsAuditDb: 'required' | 'optional';
}

export const PROFILES: Record<string, Profile> = {
  studio: {
    name: 'studio',
    description: 'Runs the orchestrator, the local models and the cloud model calls.',
    needsOllama: true,
    needsAnthropicKey: true,
    needsAuditDb: 'optional',
  },
};

/*
 * What the pipeline needs on a machine (CLAUDE.md, "one tool per machine"). Every setting the code
 * reads and every outside command it runs is declared here, and each names the `fsa doctor` check
 * that covers it. test/needs.test.ts scans src/ and fails on anything undeclared or unchecked. The
 * scan reads the common shapes, not every possible one (src/needs.ts says which), so the same test
 * also limits which files may import node:child_process.
 */

/** A setting in the profile's settings file. */
export interface SettingKey {
  key: string;
  note: string;
  example?: string;
  /** The name of the `fsa doctor` check that covers it. */
  doctor: string;
}

/** Keys a profile's env file may set, with a note each; `fsa install` writes them as a template. */
export const SETTING_KEYS: ReadonlyArray<SettingKey> = [
  { key: 'OLLAMA_URL', note: 'Local Ollama server; must be a loopback address.', example: 'http://127.0.0.1:11434', doctor: 'Ollama' },
  { key: 'ANTHROPIC_API_KEY', note: 'Claude API key. Keep this file private (mode 600).', doctor: 'Claude API key' },
  { key: 'FSA_AUDIT_DATABASE_URL', note: 'Postgres URL for the audit log (optional until the audit log is built).', doctor: 'Audit log database' },
];

/**
 * Settings read only from the environment, to override a default (where files live, which
 * profile). They have working defaults, so `fsa doctor` needs no check for them.
 */
export const ENV_OVERRIDES: ReadonlyArray<{ key: string; note: string }> = [
  { key: 'FSA_CONFIG_DIR', note: 'Where the settings files live (default ~/.config/fsa).' },
  { key: 'XDG_CONFIG_HOME', note: 'The base for the default settings directory.' },
  { key: 'FSA_PROFILE', note: 'Which profile to use (default studio).' },
  { key: 'FSA_STATE_DIR', note: 'Where run state lives (default ~/.local/state/fsa).' },
  { key: 'XDG_STATE_HOME', note: 'The base for the default state directory.' },
  { key: 'PATH', note: "The system's command search path, where fsa doctor looks for the commands below." },
];

/** An outside command the code runs. `fsa doctor` checks it is installed, as "Command: <name>". */
export interface CommandNeed {
  name: string;
  note: string;
  /** Per profile: required (doctor fails without it) or optional (doctor warns). */
  profiles: Record<string, 'required' | 'optional'>;
}

export const COMMANDS: ReadonlyArray<CommandNeed> = [
  { name: 'git', note: 'Reads diffs and files at a commit, and makes worktrees for the coding benchmark.', profiles: { studio: 'required' } },
  { name: 'gh', note: 'Reads CI runs for triage (fsa run triage-ci, fsa run review --ci-run).', profiles: { studio: 'optional' } },
  { name: 'claude', note: 'Claude Code, run headless by the coding benchmark.', profiles: { studio: 'optional' } },
];

export function getProfile(name: string): Profile {
  const p = PROFILES[name];
  if (!p) {
    throw new Error(`Unknown profile "${name}". Known profiles: ${Object.keys(PROFILES).join(', ')}`);
  }
  return p;
}
