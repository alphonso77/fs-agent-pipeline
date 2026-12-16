import { connect } from 'node:net';

import type { Settings } from './config.js';
import type { Profile } from './profiles.js';
import { describeConfigError, loadModelsConfig } from './models/config.js';

export type CheckStatus = 'pass' | 'warn' | 'fail';

export interface CheckResult {
  name: string;
  status: CheckStatus;
  detail: string;
}

/** What the checks reach outside the process, so tests can replace it. */
export interface CheckDeps {
  fetch: typeof fetch;
  /** Resolves true when a TCP connection to host:port opens within the timeout. */
  canConnect: (host: string, port: number, timeoutMs: number) => Promise<boolean>;
  nodeVersion: string;
}

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const MIN_NODE_MAJOR = 22;
const TIMEOUT_MS = 3000;

export const realDeps: CheckDeps = {
  fetch: globalThis.fetch,
  nodeVersion: process.versions.node,
  canConnect: (host, port, timeoutMs) =>
    new Promise((resolve) => {
      const socket = connect({ host, port });
      const done = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(timeoutMs, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    }),
};

export function checkNode(deps: CheckDeps): CheckResult {
  const major = Number(deps.nodeVersion.split('.')[0]);
  return major >= MIN_NODE_MAJOR
    ? { name: 'Node.js', status: 'pass', detail: `v${deps.nodeVersion}` }
    : { name: 'Node.js', status: 'fail', detail: `v${deps.nodeVersion}; needs ${MIN_NODE_MAJOR} or later` };
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

export async function checkOllama(settings: Settings, deps: CheckDeps): Promise<CheckResult> {
  const name = 'Ollama';
  const raw = settings.OLLAMA_URL || DEFAULT_OLLAMA_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { name, status: 'fail', detail: `OLLAMA_URL is not a URL: ${raw}` };
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    return { name, status: 'fail', detail: `OLLAMA_URL must be a loopback address, not ${url.hostname}` };
  }
  try {
    const res = await deps.fetch(new URL('/api/tags', url), { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!res.ok) return { name, status: 'fail', detail: `${url.origin} answered HTTP ${res.status}` };
    const body = (await res.json()) as { models?: Array<{ name?: string }> };
    const models = (body.models ?? []).map((m) => m.name).filter(Boolean);
    return models.length
      ? { name, status: 'pass', detail: `${url.origin}, ${models.length} model(s) installed` }
      : { name, status: 'warn', detail: `${url.origin} answers but has no models installed` };
  } catch {
    return { name, status: 'fail', detail: `no answer from ${url.origin}; is Ollama running?` };
  }
}

/** Checks only that the key is set and looks like a Claude key; never prints or sends it. */
export function checkAnthropicKey(settings: Settings): CheckResult {
  const name = 'Claude API key';
  const key = settings.ANTHROPIC_API_KEY;
  if (!key) return { name, status: 'fail', detail: 'ANTHROPIC_API_KEY is not set' };
  if (!key.startsWith('sk-ant-')) return { name, status: 'fail', detail: 'ANTHROPIC_API_KEY is set but does not look like a Claude key' };
  return { name, status: 'pass', detail: 'set' };
}

export async function checkAuditDb(settings: Settings, required: boolean, deps: CheckDeps): Promise<CheckResult> {
  const name = 'Audit log database';
  const raw = settings.FSA_AUDIT_DATABASE_URL;
  if (!raw) {
    return required
      ? { name, status: 'fail', detail: 'FSA_AUDIT_DATABASE_URL is not set' }
      : { name, status: 'warn', detail: 'not configured yet (optional until the audit log is built)' };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { name, status: 'fail', detail: 'FSA_AUDIT_DATABASE_URL is not a URL' };
  }
  const port = Number(url.port || 5432);
  const ok = await deps.canConnect(url.hostname, port, TIMEOUT_MS);
  // The URL may hold a password, so only the host and port are shown.
  return ok
    ? { name, status: 'pass', detail: `reachable at ${url.hostname}:${port}` }
    : { name, status: 'fail', detail: `nothing listening at ${url.hostname}:${port}` };
}

/** The per-role model config (built-in defaults plus `models.json` in the settings directory) is valid. */
export async function checkModelsConfig(configDir: string): Promise<CheckResult> {
  const name = 'Model config';
  try {
    const { config, overrideFound } = await loadModelsConfig(configDir);
    const roles = Object.entries(config.roles)
      .map(([role, r]) => `${role}=${r?.model}`)
      .join(', ');
    const source = overrideFound ? 'defaults + models.json' : 'defaults';
    return { name, status: 'pass', detail: `${source}; $${config.budget.monthlyUsd}/month cap; ${roles}` };
  } catch (err) {
    return { name, status: 'fail', detail: describeConfigError(err) };
  }
}

export async function runChecks(profile: Profile, settings: Settings, deps: CheckDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [checkNode(deps)];
  if (profile.needsOllama) results.push(await checkOllama(settings, deps));
  if (profile.needsAnthropicKey) results.push(checkAnthropicKey(settings));
  results.push(await checkAuditDb(settings, profile.needsAuditDb === 'required', deps));
  return results;
}
