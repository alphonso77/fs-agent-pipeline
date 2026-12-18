import { constants } from 'node:fs';
import { access } from 'node:fs/promises';
import { connect } from 'node:net';
import { delimiter, join } from 'node:path';

import type { Settings } from './config.js';
import { COMMANDS, type Profile } from './profiles.js';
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
  /** Where an executable is on the PATH, or null when it isn't installed. */
  commandPath: (name: string) => Promise<string | null>;
}

export const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const MIN_NODE_MAJOR = 22;
const TIMEOUT_MS = 3000;

/** Looks for an executable on the PATH, as a shell would. */
async function realCommandPath(name: string): Promise<string | null> {
  for (const dir of (process.env.PATH ?? '').split(delimiter).filter(Boolean)) {
    const path = join(dir, name);
    try {
      await access(path, constants.X_OK);
      return path;
    } catch {
      // Not in this directory.
    }
  }
  return null;
}

export const realDeps: CheckDeps = {
  fetch: globalThis.fetch,
  nodeVersion: process.versions.node,
  commandPath: realCommandPath,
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

/** An outside command the code runs is installed (COMMANDS in src/profiles.ts). */
export async function checkCommand(name: string, note: string, need: 'required' | 'optional', deps: CheckDeps): Promise<CheckResult> {
  const check = `Command: ${name}`;
  const path = await deps.commandPath(name);
  if (path) return { name: check, status: 'pass', detail: path };
  return { name: check, status: need === 'required' ? 'fail' : 'warn', detail: `not found on the PATH. ${note}` };
}

export async function runChecks(profile: Profile, settings: Settings, deps: CheckDeps): Promise<CheckResult[]> {
  const results: CheckResult[] = [checkNode(deps)];
  if (profile.needsOllama) results.push(await checkOllama(settings, deps));
  if (profile.needsAnthropicKey) results.push(checkAnthropicKey(settings));
  results.push(await checkAuditDb(settings, profile.needsAuditDb === 'required', deps));
  for (const c of COMMANDS) {
    const need = c.profiles[profile.name];
    if (need) results.push(await checkCommand(c.name, c.note, need, deps));
  }
  return results;
}
