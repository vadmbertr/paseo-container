#!/usr/bin/env node
import { access, readFile, realpath } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import {
  DEFAULT_COMPACTOR_CANDIDATES,
  discoverAlanModelIds,
  rankAlanCompactorModels,
} from '../router-plugin/server/alan-compactor.mjs';
import {
  bounded,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_ROUTES_PATH,
  matchCatalogModel,
  resolveRolePromptPath,
  routeCandidates,
  RouteError,
} from '../router-plugin/server/core.mjs';
import { connectLocalPaseoClient } from '../router-plugin/server/daemon-client.mjs';
import { createHealthStore } from '../router-plugin/server/health.mjs';

export async function runDoctor({ client, routes, routesFilePath = DEFAULT_ROUTES_PATH, cwd = process.cwd() }) {
  const selectors = [
    ...Object.keys(routes?.roles ?? {}),
    ...Object.entries(routes?.council ?? {}).flatMap(([preset, seats]) =>
      Object.keys(seats ?? {}).map((seat) => `council/${preset}/${seat}`)),
  ];

  const catalogs = new Map();
  const catalogErrors = {};
  const issues = [];
  const checked = [];

  for (const selector of selectors) {
    const promptPath = resolveRolePromptPath(routes, selector, routesFilePath);
    if (!promptPath) {
      issues.push({ selector, severity: 'warning', message: 'No promptFile configured for route.' });
    } else {
      try {
        await access(promptPath);
      } catch {
        issues.push({ selector, severity: 'error', message: `Missing role prompt file: ${promptPath}` });
      }
    }

    const candidates = routeCandidates(routes, selector);
    let matchedCount = 0;
    for (const candidate of candidates) {
      const { provider, model, thinking } = candidate;
      if (!catalogs.has(provider)) {
        try {
          const catalog = await bounded(
            () => client.listProviderModels(provider, { cwd }),
            routes?.router?.recovery?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS,
          );
          if (catalog?.error) {
            catalogErrors[provider] = catalog.error;
            catalogs.set(provider, []);
          } else {
            catalogs.set(provider, (catalog?.models ?? []).filter((m) => m.isSelectable !== false));
          }
        } catch (err) {
          catalogErrors[provider] = err?.message || 'catalog lookup failed';
          catalogs.set(provider, []);
        }
      }
      const models = catalogs.get(provider);
      const selected = matchCatalogModel(provider, models, model, thinking);
      if (selected) {
        matchedCount += 1;
      } else if (!catalogErrors[provider]) {
        issues.push({
          selector,
          severity: 'error',
          message: `Unmatched candidate ${provider}/${model}${thinking ? `:${thinking}` : ''} (not in live catalog or unsupported thinking).`,
        });
      }
    }
    checked.push({ selector, totalCandidates: candidates.length, matchedCandidates: matchedCount });
    if (matchedCount === 0) {
      issues.push({ selector, severity: 'error', message: 'Route has zero currently available candidates.' });
    }
  }

  const alanLive = await discoverAlanModelIds({ bypassCache: true });
  const alanRanked = rankAlanCompactorModels(
    alanLive,
    routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES,
  );
  if (!alanRanked.length) {
    issues.push({
      selector: 'router',
      severity: 'warning',
      message: 'No live or cached free Alan compactor models discovered; failover will use deterministic handover fallback.',
    });
  }

  return {
    ok: !issues.some((i) => i.severity === 'error'),
    checked,
    catalogErrors,
    alanCompactor: {
      bestModel: alanRanked[0] ?? null,
      availableCount: alanRanked.length,
      rankedTop5: alanRanked.slice(0, 5),
    },
    issues,
  };
}

function formatDuration(ms) {
  const sec = Math.ceil(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem ? `${min}m${rem}s` : `${min}m`;
}

async function main() {
  const [cmd = 'status', ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const target = rest.find((arg) => !arg.startsWith('-'));
  const routesFilePath = process.env.PASEO_ROLE_ROUTES ?? DEFAULT_ROUTES_PATH;
  const healthStore = createHealthStore();

  if (cmd === 'status') {
    const snap = await healthStore.snapshot();
    const alanLive = await discoverAlanModelIds();
    const routes = JSON.parse(await readFile(routesFilePath, 'utf8'));
    const alanRanked = rankAlanCompactorModels(
      alanLive,
      routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES,
    );
    const out = {
      healthFile: healthStore.filePath,
      activeCooldowns: snap.entries,
      alanCompactor: {
        bestModel: alanRanked[0] ?? null,
        availableCount: alanRanked.length,
      },
    };
    if (json) {
      console.log(JSON.stringify(out, null, 2));
      return;
    }
    console.log(`Router compactor (Alan): ${out.alanCompactor.bestModel ? `alan/${out.alanCompactor.bestModel}` : 'unavailable (deterministic fallback)'} (${out.alanCompactor.availableCount} free chat models)`);
    if (!snap.entries.length) {
      console.log('Circuit breakers: all providers and quota pools healthy.');
      return;
    }
    console.log('Active cooldowns:');
    for (const entry of snap.entries) {
      console.log(`  - ${entry.key} [${entry.kind}] expires in ${formatDuration(entry.remainingMs)} (failures=${entry.count}): ${entry.reason}`);
    }
    return;
  }

  if (cmd === 'reset') {
    const res = await healthStore.reset(target);
    if (json) {
      console.log(JSON.stringify(res));
    } else {
      console.log(res.cleared === 'all' ? 'Cleared all router cooldowns.' : `Cleared ${res.cleared} cooldown(s) matching "${target}".`);
    }
    return;
  }

  if (cmd === 'doctor') {
    const routes = JSON.parse(await readFile(routesFilePath, 'utf8'));
    const { client } = await connectLocalPaseoClient();
    try {
      const report = await runDoctor({ client, routes, routesFilePath });
      if (json) {
        console.log(JSON.stringify(report, null, 2));
      } else {
        console.log(`Checked ${report.checked.length} routes.`);
        console.log(`Alan compactor: ${report.alanCompactor.bestModel ? `alan/${report.alanCompactor.bestModel}` : 'none'} (${report.alanCompactor.availableCount} available)`);
        for (const [provider, err] of Object.entries(report.catalogErrors)) {
          console.log(`Provider catalog note (${provider}): ${err}`);
        }
        if (!report.issues.length) {
          console.log('Doctor OK: all routes, role prompts, and models verified.');
        } else {
          for (const issue of report.issues) {
            console.log(`[${issue.severity.toUpperCase()}] ${issue.selector}: ${issue.message}`);
          }
        }
      }
      if (!report.ok) process.exitCode = 1;
    } finally {
      await client.close().catch(() => {});
    }
    return;
  }

  if (cmd === 'compact') {
    const agentId = target || process.env.PASEO_AGENT_ID?.trim();
    if (!agentId) throw new RouteError('Usage: paseo-router compact <agentId> [--to provider/model] [--json]');
    const toIdx = rest.indexOf('--to');
    let targetProvider;
    let targetModel;
    if (toIdx >= 0 && rest[toIdx + 1]) {
      const slash = rest[toIdx + 1].indexOf('/');
      if (slash <= 0 || slash === rest[toIdx + 1].length - 1) {
        throw new RouteError('--to must be in provider/model format.');
      }
      targetProvider = rest[toIdx + 1].slice(0, slash);
      targetModel = rest[toIdx + 1].slice(slash + 1);
    }
    const { client } = await connectLocalPaseoClient();
    try {
      const res = await client.invokePluginRpc('paseo-box-router', 'router.compact', {
        agentId,
        ...(targetProvider ? { targetProvider } : {}),
        ...(targetModel ? { targetModel } : {}),
      });
      if (json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          res.mode === 'in-place'
            ? `Compacted ${res.agentId} in-place via ${res.compactedBy} -> ${res.provider}/${res.model ?? 'default'}.`
            : `Compacted ${res.previousAgentId} -> ${res.agentId} via ${res.compactedBy} (${res.provider}/${res.model ?? 'default'}).`,
        );
      }
    } finally {
      await client.close().catch(() => {});
    }
    return;
  }

  throw new RouteError('Usage: paseo-router <status|reset [target]|doctor|compact [agentId] [--to provider/model]> [--json]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(await realpath(process.argv[1])).href) {
  try {
    await main();
  } catch (error) {
    console.error(`paseo-router: ${error instanceof RouteError ? error.message : error?.message || 'Unexpected error.'}`);
    process.exitCode = 1;
  }
}
