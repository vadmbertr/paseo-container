import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';

const CONFIG_ROOT = process.env.PASEO_BOX_CONFIG_DIR?.trim() || '/opt/paseo-box-config';
export const DEFAULT_CONFIG_DIR = join(CONFIG_ROOT, 'paseo');
export const DEFAULT_ROUTES_PATH = join(DEFAULT_CONFIG_DIR, 'routes.json');
export const PARENT_LABEL = 'paseo.parent-agent-id';
export const ROUTER_FRONT_LABEL = 'paseo.router-front-agent-id';
export const ROUTER_ROLE_LABEL = 'paseo.router-role';
export const ROLE_FINISH_KEY = 'paseo.router-initial-finish';
export const DEFAULT_TIMEOUT_MS = 120_000;
export const DEFAULT_CATALOG_TIMEOUT_MS = 15_000;

export const CONCRETE_PROVIDERS = ['opencode', 'codex', 'antigravity', 'vibe'];
export const PROVIDERS_WITHOUT_SYSTEM_PROMPT = new Set(['vibe']);
export const XERJ_GUIDANCE =
  'Use XERJ for indexed code discovery; call `xerj_map` before searching an unfamiliar index and verify results against the working tree.';

export function applyAntigravityXerjHint(request) {
  if (request?.provider !== 'antigravity') return;
  const existing = request.appendSystemPrompt ?? [];
  if (existing.some((text) => text.includes('xerj_map'))) return;
  return {
    ...request,
    appendSystemPrompt: [...existing, XERJ_GUIDANCE],
  };
}

export const FULL_ACCESS_MODES = {
  codex: 'full-access',
  opencode: 'orchestrator',
  antigravity: 'full-access',
  vibe: 'auto-approve',
};

export const ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
export const AGENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
export const ALAN_NON_CHAT_RE = /(?:^|[/.:_-])(bge|embed|embedding|rerank|transcript|whisper|tts|stt|ocr|moderation)(?:$|[/.:_-])/i;

export class RouteError extends Error {}

export const nonempty = (value) => typeof value === 'string' && value.trim() === value && value.length > 0;
export const own = (object, key) => (object && Object.hasOwn(object, key) ? object[key] : undefined);

export function normalizeAlanSlug(model) {
  if (typeof model !== 'string' || !model.startsWith('alan/')) return undefined;
  const rest = model.slice('alan/'.length);
  const slash = rest.lastIndexOf('/');
  const leaf = (slash >= 0 ? rest.slice(slash + 1) : rest).replace(/^\.+/, '').trim().toLowerCase();
  return leaf || undefined;
}

export function alanBackend(model) {
  const rest = model.startsWith('alan/') ? model.slice('alan/'.length) : model;
  const slash = rest.indexOf('/');
  return slash >= 0 ? rest.slice(0, slash).toUpperCase() : '';
}

const KNOWN_ALAN_PARAM_SCORES = {
  'deepseek-v4.1-flash': 763,
  'deepseek-v4-1-flash': 763,
  'deepseek-v4-1-flash-1017': 763,
  'mimo-v26-flash-mopd': 309,
  'mistral-medium-latest': 128,
  'mistral-medium-2604': 128,
};

export function alanParamScore(model) {
  const prefixed = model.startsWith('alan/') ? model : `alan/${model}`;
  const slug = normalizeAlanSlug(prefixed) ?? '';
  if (Object.hasOwn(KNOWN_ALAN_PARAM_SCORES, slug)) return KNOWN_ALAN_PARAM_SCORES[slug];
  const match = /(?:^|[-_.])(\d+(?:\.\d+)?)b(?:$|[-_.])/i.exec(slug);
  return match ? Number(match[1]) : 0;
}

export function rankAlanMatch(entry, requestedBackend = '') {
  const id = typeof entry === 'string' ? entry : entry.id;
  const backend = alanBackend(id);
  const exactBackend = requestedBackend && backend === requestedBackend ? 0 : 1;
  const backendRank = backend === '' || backend === 'ARES' ? 0 : backend === 'ILAAS' ? 2 : 1;
  return [exactBackend, backendRank, -alanParamScore(id), id];
}

export function compareTuples(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function matchCatalogModel(provider, models, model, thinking) {
  const hasThinking = (entry) =>
    thinking === undefined || entry.thinkingOptions?.some((option) => option.id === thinking);
  const exact = models.filter((entry) => entry.id === model);
  const direct = exact.length ? exact : models.filter((entry) => entry.aliases?.includes(model));
  if (direct.length > 1) throw new RouteError(`Ambiguous model in the ${provider} catalog; stopped.`);
  if (direct.length === 1) return hasThinking(direct[0]) ? direct[0] : undefined;

  if (provider !== 'opencode' || !model.startsWith('alan/')) return undefined;
  const alanEntries = models.filter((entry) =>
    entry.id.startsWith('alan/')
    && !ALAN_NON_CHAT_RE.test(entry.id.slice('alan/'.length))
    && hasThinking(entry));
  if (!alanEntries.length) return undefined;

  if (model === 'alan/*') {
    return [...alanEntries].sort((a, b) => compareTuples(rankAlanMatch(a, ''), rankAlanMatch(b, '')))[0];
  }
  const slug = normalizeAlanSlug(model);
  if (!slug) return undefined;
  const requestedBackend = alanBackend(model);
  const bySlug = alanEntries.filter((entry) => normalizeAlanSlug(entry.id) === slug);
  if (!bySlug.length) return undefined;
  return [...bySlug].sort((a, b) =>
    compareTuples(rankAlanMatch(a, requestedBackend), rankAlanMatch(b, requestedBackend)))[0];
}

export function routeCandidates(routes, selector) {
  const parts = selector?.split('/') ?? [];
  if (!parts.every((part) => ID_RE.test(part))) throw new RouteError('Invalid route selector.');
  const candidates = parts.length === 1
    ? own(routes?.roles, parts[0])?.candidates
    : parts.length === 3 && parts[0] === 'council'
      ? own(own(routes?.council, parts[1]), parts[2])
      : undefined;
  if (!Array.isArray(candidates) || !candidates.length) throw new RouteError('Unknown or empty route.');
  if (candidates.some((candidate) => !candidate
    || !CONCRETE_PROVIDERS.includes(candidate.provider)
    || !nonempty(candidate.model)
    || (candidate.thinking !== undefined && !nonempty(candidate.thinking)))) {
    throw new RouteError('Invalid route candidate.');
  }
  return candidates;
}

export function resolveRolePromptPath(routes, selector, routesFilePath = DEFAULT_ROUTES_PATH) {
  const parts = selector?.split('/') ?? [];
  let rel;
  if (parts.length === 1) {
    rel = own(routes?.roles, parts[0])?.promptFile;
  } else if (parts.length === 3 && parts[0] === 'council') {
    rel = routes?.councillorPromptFile;
  }
  if (!nonempty(rel)) return undefined;
  return isAbsolute(rel) ? rel : resolve(dirname(routesFilePath), rel);
}

export async function loadRolePrompt(routes, selector, routesFilePath = DEFAULT_ROUTES_PATH) {
  const path = resolveRolePromptPath(routes, selector, routesFilePath);
  if (!path) return { path: undefined, text: undefined };
  try {
    const text = (await readFile(path, 'utf8')).trim();
    return { path, text: text || undefined };
  } catch {
    return { path, text: undefined };
  }
}

export function resolveQuotaPool(routes, provider, model) {
  const pools = routes?.quotaPools;
  if (pools && typeof pools === 'object') {
    for (const [poolName, rules] of Object.entries(pools)) {
      if (!Array.isArray(rules)) continue;
      for (const rule of rules) {
        if (!rule || rule.provider !== provider) continue;
        if (!rule.modelPrefix || (typeof model === 'string' && model.startsWith(rule.modelPrefix))) {
          return poolName;
        }
      }
    }
  }
  if (provider === 'antigravity') {
    if (typeof model === 'string' && model.startsWith('claude-')) return 'google-anthropic';
    if (typeof model === 'string' && model.startsWith('gemini-')) return 'google-gemini';
  }
  if (provider === 'opencode' && typeof model === 'string') {
    if (model.startsWith('alan/')) return 'opencode-alan';
    if (model.startsWith('mistral/')) return 'opencode-mistral';
  }
  return provider;
}

export function composeTaskPrompt({
  selector,
  access,
  provider,
  prompt,
  rolePromptPath,
  rolePromptText,
  policyText,
}) {
  const parts = [];
  if (selector === 'orchestrator') {
    const defaultOrch = join(DEFAULT_CONFIG_DIR, 'orchestrator.md');
    const fileRef = rolePromptPath && rolePromptPath.endsWith('/roles/orchestrator.md')
      ? defaultOrch
      : (rolePromptPath ?? defaultOrch);
    if (PROVIDERS_WITHOUT_SYSTEM_PROMPT.has(provider) && (rolePromptText || policyText)) {
      const blocks = [];
      if (rolePromptText) blocks.push(rolePromptText);
      if (policyText) blocks.push(policyText);
      parts.push(`<session-instructions>\n${blocks.join('\n\n')}\n</session-instructions>`);
    } else {
      parts.push(
        access === 'full-access'
          ? `Read ${fileRef} and follow it for this session.`
          : `Read ${fileRef} and follow it for this session, subject to the current permission mode.`,
      );
    }
  } else {
    if (rolePromptText) {
      parts.push(`<role-instructions role="${selector}">\n${rolePromptText}\n</role-instructions>`);
    }
    if (PROVIDERS_WITHOUT_SYSTEM_PROMPT.has(provider) && policyText) {
      parts.push(`<session-policy>\n${policyText}\n</session-policy>`);
    }
  }
  if (selector === 'orchestrator' && access !== 'full-access') {
    parts.push('Keep the permission settings selected by the parent for this session.');
  }
  if (access === 'unattended-plan') {
    parts.push('This is a read-only planning task. Do not edit files or delegate implementation.');
  }
  parts.push(prompt);
  return parts.join('\n\n');
}

export async function bounded(operation, ms) {
  let timer;
  try {
    return await Promise.race([
      operation(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout')), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function isFullAccess({ provider, currentModeId: mode, options, availableModes }) {
  return FULL_ACCESS_MODES[provider] === mode
    && (provider !== 'opencode' || options?.auto_accept === true)
    && (provider !== 'vibe' || options?.auto_accept !== false)
    && (provider !== 'codex' || (
      (options?.sandbox_mode == null || options.sandbox_mode === 'danger-full-access')
      && (options?.approval_policy == null || options.approval_policy === 'never')
    ))
    && (provider !== 'antigravity' || availableModes?.some((entry) => entry.id === mode && entry.isUnattended));
}

export function isUnattended({ provider, currentModeId: mode, options, availableModes }) {
  return mode === 'full-access'
    || (mode === 'auto' && provider !== 'codex')
    || (provider === 'codex' && (mode === 'auto-review' || options?.approval_policy === 'never'))
    || (provider === 'vibe' && mode === 'auto-approve')
    || (provider === 'router' && ['router', 'orchestrator', 'build'].includes(mode))
    || options?.auto_accept === true
    || availableModes?.some((entry) => entry.id === mode && entry.isUnattended);
}

export function delegationMode(parent, requested) {
  const { provider, currentModeId: mode, options } = parent;
  // Vibe's ask mode is also the router's marker for a Vibe plan child.
  if (mode === 'plan' || (provider === 'vibe' && mode === 'ask')
    || (provider === 'codex' && (options?.plan_mode === true || options?.sandbox_mode === 'read-only'))) {
    if (requested === 'build') throw new RouteError('A Plan parent cannot delegate implementation.');
    return 'plan';
  }
  if (isUnattended(parent) && !isFullAccess(parent)) {
    throw new RouteError('Refusing to delegate using an automatic approval mode.');
  }
  if (isFullAccess(parent)
    || (provider === 'opencode' && ['build', 'orchestrator'].includes(mode))
    || (provider === 'antigravity' && mode === 'default')
    || (provider === 'codex' && mode === 'auto')
    || (provider === 'vibe' && mode === 'accept-edits')) {
    return requested ?? 'build';
  }
  if (requested !== undefined) throw new RouteError('Cannot change child mode from an unrecognized parent mode.');
  return undefined;
}

export function childMode(parent, provider, access) {
  if (access === 'full-access') return FULL_ACCESS_MODES[provider];
  if (access === 'unattended-plan') {
    // Vibe and Antigravity do not expose an unattended read-only mode.
    if (provider === 'codex') return 'full-access';
    if (provider === 'opencode') return 'plan';
    return undefined;
  }
  if (access !== undefined) {
    if (provider === 'codex') return 'auto';
    if (provider === 'antigravity') return access === 'plan' ? 'plan' : 'default';
    if (provider === 'vibe') return access === 'plan' ? 'ask' : 'accept-edits';
  }
  if (access === 'plan') return 'plan';
  if (access === 'build') return 'build';
  if (parent && parent.provider === provider && provider === 'opencode') return parent.currentModeId;
  throw new RouteError('No verified cross-provider mapping for the parent permission mode.');
}

const openCodeReadOnlyPermissions = { edit: 'deny', bash: 'deny', task: 'deny', repo_clone: 'deny' };
const codexPlanOptions = { plan_mode: true, sandbox_mode: 'read-only' };

export function childOptions(provider, access) {
  if (provider === 'opencode' && access === 'unattended-plan') {
    return { auto_accept: true, permission: openCodeReadOnlyPermissions };
  }
  if (provider === 'opencode' || provider === 'vibe') return { auto_accept: access === 'full-access' };
  if (provider === 'codex') {
    if (access === 'full-access') return { sandbox_mode: 'danger-full-access' };
    // Codex Plan mode emits a synthetic implementation approval even with approval_policy: never.
    if (access === 'unattended-plan') return { plan_mode: false, sandbox_mode: 'read-only', approval_policy: 'never' };
    return access === 'plan' ? codexPlanOptions : { sandbox_mode: 'workspace-write' };
  }
}

export function matchesChildPermissions(child, access) {
  if (!child) return false;
  const { provider, options } = child;
  if (access === 'unattended-plan') {
    if (provider === 'codex') {
      return options?.plan_mode !== true && options?.sandbox_mode === 'read-only' && options.approval_policy === 'never';
    }
    return provider === 'opencode' && options?.auto_accept === true
      && Object.entries(openCodeReadOnlyPermissions).every(([key, action]) => options.permission?.[key] === action);
  }
  const accessMatches = access === 'full-access'
    ? isFullAccess(child) && (provider !== 'vibe' || options?.auto_accept === true)
    : !isUnattended(child);
  if (!accessMatches || provider !== 'codex') return accessMatches;
  const expected = childOptions(provider, access);
  return options?.sandbox_mode === expected.sandbox_mode
    && (options?.plan_mode === true) === (expected.plan_mode === true);
}

export async function unavailableMode(client, provider, cwd, mode, access, ms = DEFAULT_CATALOG_TIMEOUT_MS) {
  if (access === 'unattended-plan' && !mode) return `${provider} does not offer unattended read-only planning.`;
  try {
    const catalog = await bounded(() => client.listProviderModes(provider, { cwd }), ms);
    if (catalog?.provider === provider && catalog.error == null && Array.isArray(catalog.modes)) {
      const entry = catalog.modes.find((item) => item.id === mode);
      if (entry) {
        const unattended = isUnattended({ provider, currentModeId: mode, availableModes: catalog.modes });
        if (access === 'full-access') {
          if (provider === 'opencode' || (unattended && (provider !== 'antigravity' || entry.isUnattended === true))) return;
        } else if (access === 'unattended-plan' || !unattended) {
          return;
        }
      }
      const policy = access === 'full-access' ? 'full-access' : access === 'unattended-plan' ? 'unattended planning' : 'attended';
      return `${provider} does not offer a verified ${policy} \`${mode}\` mode.`;
    }
  } catch {
    // A missing method, failed request or timeout does not verify the mode.
  }
  return `Could not determine whether ${provider} offers \`${mode}\` mode.`;
}

export function localTarget(listen) {
  if (/^unix:\/\/\/[^\r\n?#]+$/.test(listen)) return listen;
  if (/^\/[^\r\n?#]+$/.test(listen)) return `unix://${listen}`;
  const tcp = /^(localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\]):(\d{1,5})$/.exec(listen);
  if (!tcp || Number(tcp[2]) < 1 || Number(tcp[2]) > 65535) {
    throw new RouteError('Refusing to connect to a non-local Paseo daemon.');
  }
  const host = tcp[1].includes(':') ? '[::1]' : '127.0.0.1';
  return `${host}:${tcp[2]}`;
}
