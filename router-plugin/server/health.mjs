import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { resolveQuotaPool } from './core.mjs';

const MAX_BACKOFF_MS = 60 * 60_000;

export function defaultHealthPath(env = process.env) {
  const paseoHome = env.PASEO_HOME?.trim() || join(homedir(), '.paseo');
  return join(paseoHome, 'router-health.json');
}

function credentialFilesForProvider(provider, env = process.env) {
  const home = env.HOME?.trim() || homedir();
  const codexHome = env.CODEX_HOME?.trim() || join(home, '.codex');
  const vibeHome = env.VIBE_HOME?.trim() || join(home, '.vibe');
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, '.config');
  switch (provider) {
    case 'codex':
      return [join(codexHome, 'auth.json'), join(codexHome, 'config.toml')];
    case 'antigravity':
      return [join(home, '.gemini', 'config', 'config.json'), join(home, '.config', 'antigravity')];
    case 'vibe':
      return [join(vibeHome, '.env'), join(vibeHome, 'config.toml')];
    case 'opencode':
      return [join(xdgConfig, 'opencode', 'opencode.jsonc'), join(xdgConfig, 'opencode', 'opencode.json')];
    default:
      return [];
  }
}

async function latestMtimeMs(paths) {
  let latest = 0;
  for (const p of paths) {
    try {
      const info = await stat(p);
      if (info.mtimeMs > latest) latest = info.mtimeMs;
    } catch {
      // Ignore missing files.
    }
  }
  return latest;
}

export function scopeKeyFor(routes, candidate, scope) {
  if (scope === 'pool') return `pool:${resolveQuotaPool(routes, candidate.provider, candidate.model)}`;
  if (scope === 'provider') return `provider:${candidate.provider}`;
  if (scope === 'model') return `model:${candidate.provider}/${candidate.model}`;
  return null;
}

export function candidateScopeKeys(routes, candidate) {
  const keys = [
    `pool:${resolveQuotaPool(routes, candidate.provider, candidate.model)}`,
    `provider:${candidate.provider}`,
  ];
  if (candidate.model) keys.push(`model:${candidate.provider}/${candidate.model}`);
  return keys;
}

export function createHealthStore({
  filePath = defaultHealthPath(),
  now = () => Date.now(),
  env = process.env,
} = {}) {
  let state = { version: 1, entries: {} };
  let loadedMtime = -1;

  async function load(force = false) {
    if (!filePath) return state;
    try {
      const info = await stat(filePath);
      if (!force && info.mtimeMs === loadedMtime) return state;
      const parsed = JSON.parse(await readFile(filePath, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.entries && typeof parsed.entries === 'object') {
        state = { version: 1, entries: parsed.entries };
      }
      loadedMtime = info.mtimeMs;
    } catch {
      if (loadedMtime < 0) state = { version: 1, entries: {} };
    }
    return state;
  }

  async function persist() {
    if (!filePath) return;
    try {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
      await writeFile(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
      await rename(tmp, filePath);
      const info = await stat(filePath);
      loadedMtime = info.mtimeMs;
    } catch {
      // Health persistence is best-effort.
    }
  }

  function pruneExpired(ts = now()) {
    let changed = false;
    for (const [key, entry] of Object.entries(state.entries)) {
      if (!entry || typeof entry.until !== 'number' || entry.until <= ts) {
        delete state.entries[key];
        changed = true;
      }
    }
    return changed;
  }

  async function clearAuthIfCredentialsUpdated(ts = now()) {
    let changed = false;
    for (const [key, entry] of Object.entries(state.entries)) {
      if (!entry || entry.kind !== 'auth_billing' || !entry.provider) continue;
      if (entry.until <= ts) continue;
      const mtime = await latestMtimeMs(credentialFilesForProvider(entry.provider, env));
      if (mtime > (entry.recordedAt ?? 0)) {
        delete state.entries[key];
        changed = true;
      }
    }
    return changed;
  }

  async function isCandidateBlocked(routes, candidate) {
    await load();
    const ts = now();
    let dirty = pruneExpired(ts);
    dirty = (await clearAuthIfCredentialsUpdated(ts)) || dirty;
    if (dirty) await persist();

    for (const key of candidateScopeKeys(routes, candidate)) {
      const entry = state.entries[key];
      if (entry && entry.until > ts) {
        return {
          blocked: true,
          scopeKey: key,
          kind: entry.kind,
          reason: entry.reason,
          until: entry.until,
          remainingMs: entry.until - ts,
          count: entry.count ?? 1,
        };
      }
    }
    return { blocked: false };
  }

  async function recordFailure(routes, candidate, classification) {
    await load();
    const ts = now();
    pruneExpired(ts);
    if (!classification || classification.scope === 'none' || !classification.cooldownMs) return null;
    const key = scopeKeyFor(routes, candidate, classification.scope);
    if (!key) return null;
    const prev = state.entries[key];
    const count = prev ? (prev.count ?? 1) + 1 : 1;
    const multiplier = Math.min(4, 2 ** Math.min(2, count - 1));
    const cooldownMs = Math.min(MAX_BACKOFF_MS, Math.round(classification.cooldownMs * multiplier));
    const entry = {
      key,
      kind: classification.kind,
      provider: candidate.provider,
      model: candidate.model,
      pool: resolveQuotaPool(routes, candidate.provider, candidate.model),
      reason: String(classification.reason ?? '').slice(0, 400),
      count,
      recordedAt: ts,
      until: ts + cooldownMs,
    };
    state.entries[key] = entry;
    await persist();
    return entry;
  }

  async function recordSuccess(routes, candidate) {
    await load();
    let changed = pruneExpired(now());
    for (const key of candidateScopeKeys(routes, candidate)) {
      if (state.entries[key]) {
        delete state.entries[key];
        changed = true;
      }
    }
    if (changed) await persist();
  }

  async function snapshot() {
    await load(true);
    const ts = now();
    let dirty = pruneExpired(ts);
    dirty = (await clearAuthIfCredentialsUpdated(ts)) || dirty;
    if (dirty) await persist();
    return {
      now: ts,
      entries: Object.values(state.entries)
        .sort((a, b) => a.until - b.until)
        .map((entry) => ({ ...entry, remainingMs: Math.max(0, entry.until - ts) })),
    };
  }

  async function reset(target) {
    await load(true);
    if (!target || target === 'all') {
      state.entries = {};
      await persist();
      return { cleared: 'all' };
    }
    let cleared = 0;
    for (const key of Object.keys(state.entries)) {
      const entry = state.entries[key];
      if (key === target || entry?.provider === target || entry?.pool === target
        || `${entry?.provider}/${entry?.model}` === target) {
        delete state.entries[key];
        cleared += 1;
      }
    }
    await persist();
    return { cleared };
  }

  return {
    filePath,
    isCandidateBlocked,
    recordFailure,
    recordSuccess,
    snapshot,
    reset,
  };
}
