import type { PluginServerContext } from "@getpaseo/plugin/server";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  DEFAULT_COMPACTOR_CANDIDATES,
  discoverAlanModelIds,
  rankAlanCompactorModels,
} from "./server/alan-compactor.mjs";
import {
  applyAntigravityXerjHint,
  DEFAULT_ROUTES_PATH,
  ROUTER_FRONT_LABEL,
  ROUTER_ROLE_LABEL,
} from "./server/core.mjs";
import { classifyFailure } from "./server/errors.mjs";
import { createHealthStore } from "./server/health.mjs";
import { createRouterEngine, ROUTER_PROVIDER_ID } from "./server/provider.mjs";
import {
  routerCancelCompactionRpc,
  routerCompactionRpc,
  routerCompactRpc,
  routerConfigureRpc,
  routerResetRpc,
  routerStatusRpc,
  routerSwitchRpc,
} from "./shared/contracts.mjs";

async function readRoutesSafe(routesPath: string) {
  try {
    return JSON.parse(await readFile(routesPath, "utf8"));
  } catch {
    return {};
  }
}

export default function contribute(server: PluginServerContext) {
  const routesPath = process.env.PASEO_ROLE_ROUTES ?? DEFAULT_ROUTES_PATH;
  const healthStore = createHealthStore();
  const engine = createRouterEngine({
    routesPath,
    healthStore,
    conversationDirectory: join(dirname(healthStore.filePath), "router-conversations"),
  });

  server.registerProvider(engine.createRegistration());

  server.handle(routerStatusRpc, async () => {
    const [snap, routes, alanIds] = await Promise.all([
      healthStore.snapshot(),
      readRoutesSafe(routesPath),
      discoverAlanModelIds().catch(() => []),
    ]);
    const bestAlan =
      rankAlanCompactorModels(
        alanIds,
        routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES,
      )[0] ?? null;
    return {
      healthFile: healthStore.filePath,
      alanBestModel: bestAlan ? `alan/${bestAlan}` : null,
      alanAvailableCount: alanIds.length,
      activeSessions: engine.getActiveSessionCount(),
      cooldowns: snap.entries.map((entry: any) => ({
        key: entry.key,
        kind: entry.kind,
        provider: entry.provider,
        model: entry.model,
        pool: entry.pool,
        reason: entry.reason,
        count: entry.count,
        remainingMs: entry.remainingMs,
      })),
    };
  });

  server.handle(routerResetRpc, async ({ target }) => {
    return await healthStore.reset(target);
  });

  server.handle(routerCompactionRpc, ({ agentId }, { push, signal }) => {
    const release = engine.subscribeCompaction(agentId, (event) => {
      void push(event).catch(() => {});
    });
    if (signal.aborted) release();
    else signal.addEventListener("abort", release, { once: true });
  });

  server.handle(routerCancelCompactionRpc, ({ agentId }) => ({
    canceled: engine.cancelCompaction(agentId),
  }));

  server.handle(routerCompactRpc, async (input) => {
    return await engine.compactAgent(input);
  });

  server.handle(routerConfigureRpc, async (input) => {
    return await engine.configureAgent(input);
  });

  server.handle(routerSwitchRpc, async ({ agentId, provider, model, modeId, thinkingOptionId, archiveOld }) => {
    return await engine.compactAgent({
      agentId,
      targetProvider: provider,
      targetModel: model,
      targetModeId: modeId,
      thinkingOptionId,
      archiveOld,
    });
  });

  // Track children spawned by router-backed orchestrators so completions survive failover.
  server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    try {
      const snap = await paseo.agents.ref(agent.id).refresh();
      const frontId = snap?.agent?.labels?.[ROUTER_FRONT_LABEL];
      engine.trackChildForBacking(agent.parentAgentId, agent.id, frontId);
    } catch {
      engine.trackChildForBacking(agent.parentAgentId, agent.id, undefined);
    }
  });

  // Ensure Antigravity sessions receive XERJ guidance (Flaw #4 belt-and-suspenders).
  server.addHook("agent.open.before", async ({ request }) => applyAntigravityXerjHint(request));

  // The router records backing turn outcomes after any same-model retries.
  server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    if (agent.provider === ROUTER_PROVIDER_ID) return;

    await engine.handleChildTurnFinished(agent, outcome).catch(() => {});

    if (outcome.kind === "canceled") return;

    let model: string | undefined;
    try {
      const snap = await paseo.agents.ref(agent.id).refresh();
      const labels = snap?.agent?.labels;
      if (agent.parentAgentId && labels?.[ROUTER_FRONT_LABEL] === agent.parentAgentId
        && labels[ROUTER_ROLE_LABEL] === "orchestrator") return;
      model = snap?.agent?.model ?? undefined;
    } catch {
      model = undefined;
    }
    if (!model) return;

    const routes = await readRoutesSafe(routesPath);
    if (outcome.kind === "completed") {
      await healthStore.recordSuccess(routes, { provider: agent.provider, model });
      return;
    }
    if (outcome.kind === "failed") {
      const classified = classifyFailure({
        message: outcome.error?.message ?? "",
        code: outcome.error?.code ?? "",
      });
      if (classified.scope !== "none") {
        await healthStore.recordFailure(routes, { provider: agent.provider, model }, classified);
      }
    }
  });

  return async () => {
    await engine.close();
  };
}
