#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  AGENT_ID_RE,
  bounded,
  childMode,
  childOptions,
  composeTaskPrompt,
  CONCRETE_PROVIDERS,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_ROUTES_PATH,
  DEFAULT_TIMEOUT_MS,
  delegationMode,
  isFullAccess,
  matchesChildPermissions,
  loadRolePrompt,
  localTarget,
  matchCatalogModel,
  nonempty,
  normalizeAlanSlug,
  PARENT_LABEL,
  PROVIDERS_WITHOUT_SYSTEM_PROMPT,
  routeCandidates,
  RouteError,
  ROUTER_FRONT_LABEL,
  ROUTER_ROLE_LABEL,
  ROLE_FINISH_KEY,
  unavailableMode,
} from '../router-plugin/server/core.mjs';
import { connectLocalPaseoClient } from '../router-plugin/server/daemon-client.mjs';
import { classifyFailure } from '../router-plugin/server/errors.mjs';
import { createHealthStore } from '../router-plugin/server/health.mjs';

export { localTarget, normalizeAlanSlug };

async function loadDaemonPolicyText() {
  try {
    const home = process.env.PASEO_HOME?.trim() || `${process.env.HOME}/.paseo`;
    const cfg = JSON.parse(await readFile(`${home}/config.json`, 'utf8'));
    return typeof cfg?.daemon?.appendSystemPrompt === 'string' && cfg.daemon.appendSystemPrompt.trim()
      ? cfg.daemon.appendSystemPrompt.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

export async function launchRole({
  client,
  routes,
  selector,
  parentId,
  prompt,
  mode: requested,
  ms = DEFAULT_TIMEOUT_MS,
  catalogMs = routes?.router?.recovery?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
  routesFilePath = process.env.PASEO_ROLE_ROUTES ?? DEFAULT_ROUTES_PATH,
  healthStore = null,
  policyText,
}) {
  const candidates = routeCandidates(routes, selector);
  if (requested !== undefined && !['plan', 'build'].includes(requested)) {
    throw new RouteError('Child mode must be plan or build.');
  }
  if (!parentId || !AGENT_ID_RE.test(parentId)) throw new RouteError('A valid PASEO_AGENT_ID is required.');
  if (typeof prompt !== 'string' || !prompt.trim()) throw new RouteError('A prompt on stdin is required.');

  let parent;
  try {
    parent = (await bounded(() => client.fetchAgent(parentId), ms))?.agent;
  } catch {
    throw new RouteError('Could not inspect the parent on the local Paseo daemon.');
  }
  if (parent?.id !== parentId || !nonempty(parent.workspaceId) || !nonempty(parent.cwd)
    || parent.archivedAt || parent.providerUnavailable
    || !CONCRETE_PROVIDERS.includes(parent.provider)
    || !nonempty(parent.currentModeId)) {
    throw new RouteError('Paseo parent is unavailable or has no workspace or known permission mode.');
  }

  const intent = delegationMode(parent, requested);
  const unattended = isFullAccess(parent)
    || (intent === 'plan' && matchesChildPermissions(parent, 'unattended-plan'));
  const access = unattended ? (intent === 'plan' ? 'unattended-plan' : 'full-access') : intent;
  const { path: rolePromptPath, text: rolePromptText } = await loadRolePrompt(routes, selector, routesFilePath);
  const fromRouterBacking = Boolean(parent.labels?.[ROUTER_FRONT_LABEL]);

  const catalogs = new Map();
  const skipNotes = [];
  for (const candidate of candidates) {
    const { provider, model, thinking } = candidate;
    if (healthStore) {
      const check = await healthStore.isCandidateBlocked(routes, candidate);
      if (check.blocked) {
        skipNotes.push(`skipped ${provider}/${model} (${check.scopeKey}: ${check.kind})`);
        continue;
      }
    }

    if (!catalogs.has(provider)) {
      try {
        const catalog = await bounded(() => client.listProviderModels(provider, { cwd: parent.cwd }), Math.min(ms, catalogMs));
        if (catalog?.provider !== provider) throw new Error('unexpected catalog provider');
        if ([`Unknown provider: ${provider}`, `Provider ${provider} is disabled`,
          `Provider ${provider} is not available`].includes(catalog.error)) {
          catalogs.set(provider, []);
          skipNotes.push(`${provider}: ${catalog.error}`);
        } else if (catalog.error !== null || !Array.isArray(catalog.models)) {
          throw new Error(catalog.error || 'invalid catalog response');
        } else {
          catalogs.set(provider, catalog.models.filter((entry) => entry.isSelectable !== false));
        }
      } catch (err) {
        const reason = err?.message || 'catalog lookup failed';
        skipNotes.push(`${provider}: catalog unavailable (${reason})`);
        catalogs.set(provider, []);
        if (healthStore) {
          await healthStore.recordFailure(routes, candidate, {
            kind: 'transient',
            scope: 'provider',
            cooldownMs: 60_000,
            reason: `catalog lookup failed: ${reason}`,
          });
        }
        continue;
      }
    }

    const models = catalogs.get(provider);
    const selected = matchCatalogModel(provider, models, model, thinking);
    if (!selected) continue;

    const mode = childMode(parent, provider, access);
    if (access === 'full-access' || access === 'unattended-plan' || provider === 'antigravity' || provider === 'vibe') {
      const error = await unavailableMode(client, provider, parent.cwd, mode, access, Math.min(ms, catalogMs));
      if (error) {
        skipNotes.push(error);
        catalogs.set(provider, []);
        continue;
      }
    }
    const providerOptions = childOptions(provider, access);
    const task = composeTaskPrompt({
      selector,
      access,
      provider,
      prompt,
      rolePromptPath,
      rolePromptText,
      policyText: PROVIDERS_WITHOUT_SYSTEM_PROMPT.has(provider) ? policyText : undefined,
    });

    let creation;
    let registered = false;
    let child;
    try {
      child = await bounded(() => client.createAgent({
        callerAgentId: parentId,
        workspaceId: parent.workspaceId,
        cwd: parent.cwd,
        title: selector,
        provider,
        model: selected.id,
        ...(thinking === undefined ? {} : { thinkingOptionId: thinking }),
        modeId: mode,
        ...(providerOptions ? { providerOptions } : {}),
        ...(fromRouterBacking ? { background: false } : {}),
        metadata: { [ROLE_FINISH_KEY]: parentId },
        labels: {
          [ROUTER_ROLE_LABEL]: selector,
          ...(fromRouterBacking ? { [ROUTER_FRONT_LABEL]: parent.labels[ROUTER_FRONT_LABEL] } : {}),
        },
        onEvent(snapshot) {
          creation = snapshot;
          registered ||= Boolean(snapshot.agent) || ['agent_ready', 'prompt_started', 'completed'].includes(snapshot.phase);
        },
      }), ms);
    } catch (error) {
      if (!registered && creation?.kind === 'agent' && creation.phase === 'failed'
        && creation.failedStage === 'agent' && creation.outcomeUnknown === false) {
        const message = creation.error || error?.message || 'create failed';
        const classified = classifyFailure({ message });
        skipNotes.push(`${provider}/${selected.id}: ${message}`);
        if (healthStore) await healthStore.recordFailure(routes, { provider, model: selected.id }, classified);
        if (classified.scope === 'provider' || [`Provider '${provider}' is disabled`, `Provider '${provider}' is not available`].includes(creation.error)) {
          catalogs.set(provider, []);
        }
        continue;
      }
      throw new RouteError('Paseo create failed or its outcome is unknown. No prompt sent; inspect Paseo before retrying.');
    }

    const childId = child?.id;
    const validChildId = typeof childId === 'string' && AGENT_ID_RE.test(childId) && childId !== parentId;
    if (!validChildId || child.workspaceId !== parent.workspaceId || child.cwd !== parent.cwd
      || child.labels?.[PARENT_LABEL] !== parentId || child.provider !== provider
      || child.model !== selected.id || child.currentModeId !== mode
      || child.providerUnavailable || child.archivedAt || child.status !== 'idle'
      || !matchesChildPermissions(child, access)
      || (thinking !== undefined && (child.thinkingOptionId !== thinking
        || (child.effectiveThinkingOptionId != null && child.effectiveThinkingOptionId !== thinking)))) {
      throw new RouteError(`Created agent did not match the requested route or parent${validChildId ? ` (${childId})` : ''}. No prompt sent; inspect Paseo before retrying.`);
    }

    // From here on, a failure cannot prove the prompt didn't start.
    try {
      await bounded(() => client.sendAgentMessage(childId, task, { sourceAgentId: parentId }), ms);
    } catch {
      throw new RouteError(`Paseo did not acknowledge the prompt for ${childId}. It may have started; do not retry.`);
    }
    if (healthStore) await healthStore.recordSuccess(routes, { provider, model: selected.id });
    return { agentId: childId, provider, model: selected.id, ...(thinking === undefined ? {} : { thinking }) };
  }
  throw new RouteError(['Route exhausted: no available candidate matched the model and thinking requirements.',
    ...skipNotes].join(' '));
}

async function main() {
  const args = process.argv.slice(2);
  const [selector, flag, mode] = args;
  if (process.stdin.isTTY || (args.length !== 1
    && !(args.length === 3 && flag === '--mode' && ['plan', 'build'].includes(mode)))) {
    throw new RouteError('Usage: paseo-role <role|council/preset/seat> [--mode plan|build] < prompt.txt');
  }
  const parentId = process.env.PASEO_AGENT_ID?.trim();
  if (!parentId || !AGENT_ID_RE.test(parentId)) throw new RouteError('A valid PASEO_AGENT_ID is required.');
  const prompt = readFileSync(0, 'utf8');
  if (!prompt.trim()) throw new RouteError('A prompt on stdin is required.');
  const routesFilePath = process.env.PASEO_ROLE_ROUTES ?? DEFAULT_ROUTES_PATH;
  let routes;
  try {
    routes = JSON.parse(await readFile(routesFilePath, 'utf8'));
  } catch {
    throw new RouteError('Could not read route configuration.');
  }
  routeCandidates(routes, selector);

  const healthStore = createHealthStore();
  const policyText = await loadDaemonPolicyText();
  const { client } = await connectLocalPaseoClient();
  try {
    console.log(JSON.stringify(await launchRole({
      client,
      routes,
      selector,
      parentId,
      prompt,
      mode,
      routesFilePath,
      healthStore,
      policyText,
    })));
  } finally {
    await client.close().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(`paseo-role: ${error instanceof RouteError ? error.message : 'Unexpected error; inspect Paseo before retrying.'}`);
    process.exitCode = 1;
  }
}
