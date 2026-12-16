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

/** Keys a profile's env file may set, with a note each; `fsa install` writes them as a template. */
export const SETTING_KEYS: ReadonlyArray<{ key: string; note: string; example?: string }> = [
  { key: 'OLLAMA_URL', note: 'Local Ollama server; must be a loopback address.', example: 'http://127.0.0.1:11434' },
  { key: 'ANTHROPIC_API_KEY', note: 'Claude API key. Keep this file private (mode 600).' },
  { key: 'FSA_AUDIT_DATABASE_URL', note: 'Postgres URL for the audit log (optional until the audit log is built).' },
];

export function getProfile(name: string): Profile {
  const p = PROFILES[name];
  if (!p) {
    throw new Error(`Unknown profile "${name}". Known profiles: ${Object.keys(PROFILES).join(', ')}`);
  }
  return p;
}
