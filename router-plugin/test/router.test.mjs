import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { launchRole } from '../../router/paseo-role.mjs';
import { runDoctor } from '../../router/paseo-router.mjs';
import {
  compactSessionForHandover,
  deriveFallbackTitle,
  rankAlanCompactorModels,
  resetAlanCacheForTest,
  summarizeSessionTitle,
} from '../server/alan-compactor.mjs';
import { applyAntigravityXerjHint, ROUTER_FRONT_LABEL, ROUTER_ROLE_LABEL } from '../server/core.mjs';
import { classifyFailure, parseRetryAfterMs } from '../server/errors.mjs';
import { createHealthStore } from '../server/health.mjs';
import { createRouterEngine } from '../server/provider.mjs';

const REPO_ROUTES_PATH = resolve(import.meta.dirname, '../../config/paseo/routes.json');

test('error classifier categorizes quota, rate-limit, auth, overflow, model-invalid, and cancel accurately', () => {
  const now = 1_700_000_000_000;
  assert.equal(classifyFailure({ canceled: true }).retryable, false);
  assert.equal(classifyFailure({ message: 'maximum context length exceeded' }).kind, 'context_overflow');
  assert.equal(classifyFailure({ message: 'maximum context length exceeded' }).scope, 'none');

  const quota = classifyFailure({ message: 'RESOURCE_EXHAUSTED: quota exceeded, retry after 20m', now });
  assert.equal(quota.kind, 'quota_exhausted');
  assert.equal(quota.scope, 'pool');
  assert.equal(quota.cooldownMs, 20 * 60_000);

  const rl = classifyFailure({ message: 'HTTP 429 Too Many Requests; try again in 45s', now });
  assert.equal(rl.kind, 'rate_limit');
  assert.equal(rl.scope, 'model');
  assert.equal(rl.cooldownMs, 45_000);

  const auth = classifyFailure({ message: '401 Unauthorized: invalid_api_key' });
  assert.equal(auth.kind, 'auth_billing');
  assert.equal(auth.scope, 'provider');

  const invalid = classifyFailure({ message: 'model_not_found: mistral-unknown does not exist' });
  assert.equal(invalid.kind, 'model_invalid');
  assert.equal(invalid.scope, 'model');

  assert.equal(parseRetryAfterMs('retry after 90 seconds', now), 90_000);
  assert.equal(parseRetryAfterMs('HTTP 503; Retry-After: 12', now), 12_000);
  assert.equal(parseRetryAfterMs('Retry-After: ' + new Date(now + 12_000).toUTCString(), now), 12_000);
});

test('health store isolates OpenCode Mistral quota pool from OpenCode Alan and Vibe quota pools', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-router-health-'));
  try {
    let clock = 1_700_000_000_000;
    const routes = JSON.parse(await readFile(REPO_ROUTES_PATH, 'utf8'));
    const store = createHealthStore({ filePath: join(dir, 'health.json'), now: () => clock });

    await store.recordFailure(
      routes,
      { provider: 'opencode', model: 'mistral/mistral-large-latest' },
      classifyFailure({ message: 'quota exhausted' }),
    );

    const siblingMistral = await store.isCandidateBlocked(routes, { provider: 'opencode', model: 'mistral/codestral-latest' });
    assert.equal(siblingMistral.blocked, true);
    assert.equal(siblingMistral.scopeKey, 'pool:opencode-mistral');

    const alanPool = await store.isCandidateBlocked(routes, { provider: 'opencode', model: 'alan/gpt-oss-120b' });
    assert.equal(alanPool.blocked, false);

    const vibePool = await store.isCandidateBlocked(routes, { provider: 'vibe', model: 'mistral-large-4-0' });
    assert.equal(vibePool.blocked, false);

    // Persisted across fresh store instance.
    const store2 = createHealthStore({ filePath: join(dir, 'health.json'), now: () => clock });
    const persisted = await store2.isCandidateBlocked(routes, { provider: 'opencode', model: 'mistral/zai-glm-5-3' });
    assert.equal(persisted.blocked, true);

    // Expires cleanly after cooldown elapses.
    clock += 16 * 60_000;
    const afterExpiry = await store2.isCandidateBlocked(routes, { provider: 'opencode', model: 'mistral/codestral-latest' });
    assert.equal(afterExpiry.blocked, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Alan compactor ranks highest-capability free models and falls back cleanly', async () => {
  const ranked = rankAlanCompactorModels([
    'ares-bge-m3',
    'qwen-3.8-27b',
    'ILAAS/.mistral-small-4-119b',
    'mistral-small-4-119b',
    'gpt-oss-120b',
    'mimo-v26-flash-mopd',
  ]);
  assert.deepEqual(ranked.slice(0, 5), [
    'mimo-v26-flash-mopd',
    'gpt-oss-120b',
    'mistral-small-4-119b',
    'qwen-3.8-27b',
    'ILAAS/.mistral-small-4-119b',
  ]);
  assert.equal(ranked.includes('ares-bge-m3'), false);

  resetAlanCacheForTest();
  const requests = [];
  const fetchMock = async (url, init) => {
    if (url.endsWith('/models')) {
      return {
        ok: true,
        async json() {
          return { data: [{ id: 'gpt-oss-120b' }, { id: 'mistral-small-4-119b' }] };
        },
      };
    }
    const body = JSON.parse(init.body);
    requests.push(body.model);
    if (body.model === 'gpt-oss-120b') {
      return { ok: false, status: 503 };
    }
    return {
      ok: true,
      async json() {
        return {
          choices: [{
            message: {
              content: '## Session Handover (Compacted)\n### Goal & Key Decisions\nFix auth bug in src/auth.ts.\n### Completed Work\nRead src/auth.ts.\n### Interrupted Turn & Workspace State\nNone.\n### Child Agents (IDs & Status)\nchild-1 (explorer, completed)\n### Recovery Instructions\nContinue directly.',
            },
          }],
        };
      },
    };
  };

  const result = await compactSessionForHandover({
    routes: {},
    failedCandidate: { provider: 'vibe', model: 'mistral-large-4-0' },
    failureReason: '429 quota exceeded',
    turnLedger: [{ userPrompt: 'Fix auth bug', assistantReply: 'Investigated src/auth.ts' }],
    activeChildren: [{ id: 'child-1', role: 'explorer', status: 'idle' }],
    pendingPrompt: 'Apply the fix now',
    env: { ALAN_API_KEY: 'test-key' },
    fetchImpl: fetchMock,
  });

  assert.deepEqual(requests, ['gpt-oss-120b', 'mistral-small-4-119b']);
  assert.equal(result.compactedBy, 'alan/mistral-small-4-119b');
  assert.match(result.text, /Session Handover \(Compacted\)/);
  assert.match(result.text, /Apply the fix now/);

  // Deterministic fallback when API key missing.
  const fallback = await compactSessionForHandover({
    routes: {},
    failedCandidate: { provider: 'vibe', model: 'mistral-large-4-0' },
    failureReason: '503 service unavailable',
    turnLedger: [{ userPrompt: 'Step 1', assistantReply: 'Done 1' }],
    pendingPrompt: 'Step 2',
    env: {},
  });
  assert.equal(fallback.compactedBy, 'deterministic-fallback');
  assert.match(fallback.text, /Session Handover \(Automatic Failover\)/);
  assert.match(fallback.text, /Step 2/);
});

test('router provider exposes only orchestrator model with special router mode and immediately recovers via Alan compaction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-router-prov-'));
  try {
    const routes = JSON.parse(await readFile(REPO_ROUTES_PATH, 'utf8'));
    const healthStore = createHealthStore({ filePath: join(dir, 'health.json') });

    const createdAgents = new Map();
    const sentPrompts = [];
    const archivedIds = [];
    const subscribers = new Set();
    const usageObservers = new Set();
    const contextUsage = { contextWindowUsedTokens: 10_000, contextWindowMaxTokens: 200_000 };
    let seq = 0;

    const fakeClient = {
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      observeAgents(options) {
        assert.deepEqual(options.filter.labels, {
          [ROUTER_FRONT_LABEL]: 'front-agent',
          [ROUTER_ROLE_LABEL]: 'orchestrator',
        });
        assert.equal(options.includeBackground, true);
        let observer;
        return {
          ready: Promise.resolve(),
          subscribe(value) {
            observer = value;
            usageObservers.add(observer);
          },
          async release() {
            usageObservers.delete(observer);
          },
        };
      },
      async listProviderModels(provider) {
        if (provider === 'vibe') {
          return {
            provider,
            error: null,
            models: [{ id: 'zai-glm-5-3', thinkingOptions: [{ id: 'high' }] }],
          };
        }
        if (provider === 'opencode') {
          return {
            provider,
            error: null,
            models: [{ id: 'mistral/zai-glm-5-3' }],
          };
        }
        return { provider, error: `Provider ${provider} is disabled`, models: [] };
      },
      async listProviderModes(provider) {
        if (provider === 'vibe') {
          return {
            provider,
            error: null,
            modes: [{ id: 'ask' }, { id: 'accept-edits' }, { id: 'auto-approve', isUnattended: true }],
          };
        }
        return { provider, error: null, modes: [{ id: 'plan' }, { id: 'build' }, { id: 'orchestrator', isUnattended: true }] };
      },
      async createAgent(cfg) {
        seq += 1;
        const id = `backing-${seq}`;
        const agent = {
          id,
          provider: cfg.provider,
          model: cfg.model,
          currentModeId: cfg.modeId,
          workspaceId: cfg.workspaceId,
          cwd: cfg.cwd,
          status: 'idle',
          options: cfg.providerOptions,
          labels: { ...(cfg.labels ?? {}), ...(cfg.callerAgentId ? { 'paseo.parent-agent-id': cfg.callerAgentId } : {}) },
          background: cfg.background,
        };
        createdAgents.set(id, agent);
        return agent;
      },
      async fetchAgent(id) {
        return { agent: createdAgents.get(id) };
      },
      async archiveAgent(id) {
        archivedIds.push(id);
        const a = createdAgents.get(id);
        if (a) a.archivedAt = new Date().toISOString();
      },
      async sendAgentMessage(agentId, text) {
        sentPrompts.push({ agentId, text });
        const agent = createdAgents.get(agentId);
        const emitStream = (event) => {
          for (const sub of subscribers) sub({ type: 'agent_stream', agentId, event });
        };
        queueMicrotask(() => {
          if (agent.provider === 'vibe' && sentPrompts.length === 1) {
            for (const observer of usageObservers) {
              observer.update({
                type: 'agent_update',
                payload: { kind: 'upsert', agent: { ...agent, lastUsage: contextUsage } },
              });
            }
            emitStream({ type: 'timeline', item: { id: 'm1', type: 'assistant_message', text: 'Turn 1 complete on Vibe.' } });
            emitStream({ type: 'turn_completed' });
          } else if (agent.provider === 'vibe' && sentPrompts.length === 2) {
            emitStream({
              type: 'timeline',
              item: { id: 't1', callId: 'c1', type: 'tool_call', name: 'edit_file', status: 'completed', detail: { type: 'edit', filePath: 'src/app.ts' } },
            });
            emitStream({ type: 'turn_failed', error: '429 quota exceeded for vibe plan' });
          } else if (text === 'Trigger router exhaustion') {
            emitStream({ type: 'turn_failed', error: '429 quota exceeded for mistral plan' });
          } else if (agent.provider === 'opencode') {
            emitStream({ type: 'timeline', item: { id: 'm2', type: 'assistant_message', text: 'Recovered seamlessly on OpenCode Mistral.' } });
            emitStream({ type: 'turn_completed' });
          }
        });
      },
    };

    const compactedCalls = [];
    const engine = createRouterEngine({
      routesPath: REPO_ROUTES_PATH,
      healthStore,
      connectClient: async () => ({ client: fakeClient }),
      discoverAlanFn: async () => ['gpt-oss-120b', 'mistral-small-4-119b'],
      gitStatusFn: async () => '## main\n M src/app.ts',
      compactFn: async (input) => {
        compactedCalls.push(input);
        input.onProgress('Automatic handover…');
        return {
          text: `## Session Handover (Compacted)\nPrior edit: src/app.ts\n\n### Pending User Request\n${input.pendingPrompt}`,
          compactedBy: 'alan/gpt-oss-120b',
          model: 'gpt-oss-120b',
        };
      },
    });

    const reg = engine.createRegistration();
    const conn = await reg.connect({ versions: [1], capabilities: [] });
    const events = [];
    conn.onEvent((ev) => events.push(ev));
    const routedModel = () => events.findLast((event) => event.type === 'session.metrics')
      ?.metrics.find((metric) => metric.label === 'Orchestrator')?.value;

    // 1. Check catalog: ONLY orchestrator model, OpenCode-style orchestrator/build/plan agents.
    await conn.send({ type: 'catalog', requestId: 'cat-1' });
    const cat = events.find((e) => e.type === 'catalog');
    assert.deepEqual(cat.catalog.models.map((m) => m.id), ['orchestrator']);
    assert.equal(cat.catalog.defaultModel, 'orchestrator');
    assert.equal(cat.catalog.defaultMode, 'orchestrator');
    assert.deepEqual(cat.catalog.modes.map((m) => m.id), ['orchestrator', 'build', 'plan']);

    // 2. Open router session (legacy 'router' mode normalizes to 'orchestrator').
    await conn.send({
      type: 'session.open',
      requestId: 'open-1',
      sessionId: 'sess-1',
      history: 'skip',
      config: {
        cwd: '/workspace/paseo-container',
        env: { PASEO_AGENT_ID: 'front-agent', PASEO_WORKSPACE_ID: 'ws-1' },
        mcpServers: {},
        settings: {},
        mode: 'router',
        persist: true,
      },
    });
    assert.ok(events.some((e) => e.type === 'session.ready' && e.requestId === 'open-1'));
    assert.equal(events.findLast((e) => e.type === 'session.config').config.mode, 'orchestrator');
    assert.deepEqual(cat.catalog.models[0].thinkingOptions.map((o) => o.id), ['low', 'medium', 'high', 'xhigh', 'max']);
    assert.equal(routedModel(), 'vibe/zai-glm-5-3 (high)');

    const waitTurnDone = () => new Promise((resolve) => {
      const off = conn.onEvent((ev) => {
        if (ev.type === 'session.turn' && ['completed', 'failed', 'canceled'].includes(ev.state)) {
          off();
          resolve(ev);
        }
      });
    });

    // 3. Turn 1 succeeds on Vibe.
    const t1Done = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-1',
      prompt: { clientMessageId: 'msg-1', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'Inspect src/app.ts' }] } },
    });
    const firstTurn = await t1Done;
    assert.equal(firstTurn.state, 'completed', firstTurn.error?.message);
    // A cold turn announces itself: route selection at Enter, the spawned harness when ready.
    const noticeMessages = (prefix) => events
      .filter((e) => e.type === 'timeline.item' && e.item.type === 'notification' && String(e.item.id).startsWith(prefix))
      .map((e) => e.item.message);
    assert.match(noticeMessages('router-start:').at(-1), /selecting route and spawning harness/);
    assert.match(noticeMessages('router-ready:').at(-1), /Orchestrator session ready on vibe\/zai-glm-5-3/);
    assert.equal(createdAgents.get('backing-1').provider, 'vibe');
    assert.equal(createdAgents.get('backing-1').background, true);
    assert.equal(routedModel(), 'vibe/zai-glm-5-3 (high)');
    assert.deepEqual(events.findLast((event) => event.type === 'session.usage').usage, contextUsage);
    assert.equal(usageObservers.size, 0);
    const persistence = structuredClone(events.findLast((event) => event.type === 'session.persistence').persistence);
    assert.deepEqual(persistence.data.contextUsage, contextUsage);

    assert.equal(engine.trackChildForBacking('front-agent', 'backing-unregistered', 'front-agent'), false);
    assert.equal(engine.trackChildForBacking('front-agent', 'backing-1', 'front-agent'), false);
    const promptCountBeforeBackingFinish = sentPrompts.length;
    await engine.handleChildTurnFinished({ id: 'backing-1', title: 'orchestrator', provider: 'vibe' }, { kind: 'completed' });
    assert.equal(sentPrompts.length, promptCountBeforeBackingFinish);

    assert.equal(engine.trackChildForBacking('backing-1', 'child-explorer-1', 'front-agent'), true);

    // 4. Turn 2 fails mid-turn on Vibe -> compacts via Alan -> immediately recovers on OpenCode Mistral!
    const autoProgress = [];
    const releaseAuto = engine.subscribeCompaction('front-agent', (event) => autoProgress.push(event));
    const t2Done = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-1',
      prompt: { clientMessageId: 'msg-2', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'Finish refactoring src/app.ts' }] } },
    });
    assert.equal((await t2Done).state, 'completed');

    releaseAuto();
    assert.deepEqual(autoProgress.map(({ trigger, status }) => [trigger, status]), [
      ['auto', 'loading'], ['auto', 'loading'], ['auto', 'completed'],
    ]);
    assert.equal(autoProgress[1].text, 'Automatic handover…');
    assert.match(autoProgress[2].text, /Prior edit/);

    assert.equal(compactedCalls.length, 1);
    assert.equal(compactedCalls[0].interruptedTurn.toolCalls[0].name, 'edit_file');
    assert.equal(compactedCalls[0].workspaceSummary, '## main\n M src/app.ts');
    assert.equal(archivedIds.includes('backing-1'), true);
    assert.equal(createdAgents.get('backing-2').provider, 'opencode');
    assert.equal(routedModel(), 'opencode/mistral/zai-glm-5-3 (default)');
    assert.match(sentPrompts[2].text, /Session Handover \(Compacted\)/);

    const vibeBlocked = await healthStore.isCandidateBlocked(routes, { provider: 'vibe', model: 'zai-glm-5-3' });
    assert.equal(vibeBlocked.blocked, true);
    assert.equal(vibeBlocked.scopeKey, 'pool:vibe');

    // Child spawned by backing-1 finishes after failover -> re-homed to backing-2!
    await engine.handleChildTurnFinished({ id: 'child-explorer-1', title: 'explorer', provider: 'opencode' }, { kind: 'completed' });
    assert.equal(sentPrompts.at(-1).agentId, 'backing-2');
    assert.match(sentPrompts.at(-1).text, /child-explorer-1/);

    const t3Done = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-1',
      prompt: { clientMessageId: 'msg-3', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'Trigger router exhaustion' }] } },
    });
    assert.equal((await t3Done).state, 'failed');
    assert.equal(routedModel(), 'standby');
    // Warm and recovered turns stay quiet: exactly the one cold-start pair.
    assert.equal(noticeMessages('router-start:').length, 1);
    assert.equal(noticeMessages('router-ready:').length, 1);

    const poisonedPersistence = structuredClone(persistence);
    poisonedPersistence.data.childAgentIds = [
      poisonedPersistence.data.activeBackingAgentId,
      'child-explorer-1',
    ];
    await conn.send({
      type: 'session.open',
      requestId: 'restore-1',
      sessionId: 'restored-session',
      config: { cwd: '/workspace/paseo-container' },
      persistence: poisonedPersistence,
    });
    assert.deepEqual(events.findLast((event) => event.type === 'session.usage').usage, contextUsage);
    const restoredOpen = events.findLast((event) => event.type === 'session.opened');
    assert.deepEqual(restoredOpen.persistence.data.childAgentIds, ['child-explorer-1']);
    const promptCountBeforeRestoredBackingFinish = sentPrompts.length;
    await engine.handleChildTurnFinished(
      { id: poisonedPersistence.data.activeBackingAgentId, title: 'orchestrator', provider: 'vibe' },
      { kind: 'completed' },
    );
    assert.equal(sentPrompts.length, promptCountBeforeRestoredBackingFinish);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paseo-role loads per-role prompt, skips cooled-down pools, survives catalog timeout, and marks router-backed children visible', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-role-enh-'));
  try {
    const routes = JSON.parse(await readFile(REPO_ROUTES_PATH, 'utf8'));
    const healthStore = createHealthStore({ filePath: join(dir, 'health.json') });

    // Cool down Vibe pool so fixer-scoped skips Vibe and lands on OpenCode Mistral.
    await healthStore.recordFailure(
      routes,
      { provider: 'vibe', model: 'mistral-large-4-0' },
      classifyFailure({ message: 'quota exhausted' }),
    );

    const calls = [];
    const client = {
      async fetchAgent() {
        return {
          agent: {
            id: 'backing-orch',
            provider: 'opencode',
            currentModeId: 'orchestrator',
            options: { auto_accept: true },
            workspaceId: 'ws-1',
            cwd: '/workspace/paseo-container',
            background: true,
            labels: { [ROUTER_FRONT_LABEL]: 'front-router' },
          },
        };
      },
      async listProviderModels(provider) {
        calls.push(['catalog', provider]);
        if (provider === 'opencode') {
          return { provider, error: null, models: [{ id: 'mistral/zai-glm-5-3-flash' }] };
        }
        return { provider, error: null, models: [] };
      },
      async listProviderModes(provider) {
        return { provider, modes: [{ id: 'orchestrator', isUnattended: true }] };
      },
      async createAgent(cfg) {
        calls.push(['create', cfg.provider, cfg.model, cfg.background]);
        return {
          id: 'child-fixer',
          provider: cfg.provider,
          model: cfg.model,
          thinkingOptionId: cfg.thinkingOptionId,
          currentModeId: cfg.modeId,
          workspaceId: cfg.workspaceId,
          cwd: cfg.cwd,
          status: 'idle',
          options: cfg.providerOptions,
          labels: { 'paseo.parent-agent-id': cfg.callerAgentId, ...cfg.labels },
        };
      },
      async sendAgentMessage(id, text) {
        calls.push(['send', id, text]);
      },
    };

    const res = await launchRole({
      client,
      routes,
      selector: 'fixer-scoped',
      parentId: 'backing-orch',
      prompt: 'Fix typo in README.md',
      mode: 'build',
      routesFilePath: REPO_ROUTES_PATH,
      healthStore,
    });

    assert.deepEqual(res, { agentId: 'child-fixer', provider: 'opencode', model: 'mistral/zai-glm-5-3-flash' });
    assert.equal(calls.some(([op, p]) => op === 'catalog' && p === 'vibe'), false);
    assert.deepEqual(calls.find(([op]) => op === 'create'), ['create', 'opencode', 'mistral/zai-glm-5-3-flash', false]);
    const sent = calls.find(([op]) => op === 'send')[2];
    assert.match(sent, /<role-instructions role="fixer-scoped">/);
    assert.match(sent, /ponytail skill/);
    assert.match(sent, /Fix typo in README\.md/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('paseo-router doctor verifies all routes, council seats, and role prompts', async () => {
  const routes = JSON.parse(await readFile(REPO_ROUTES_PATH, 'utf8'));
  const fakeClient = {
    async listProviderModels(provider) {
      const catalog = {
        vibe: [
          { id: 'zai-glm-5-3', thinkingOptions: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
          { id: 'zai-glm-5-3-flash', thinkingOptions: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
          { id: 'zai-glm-5-3-flash-vibe-free', thinkingOptions: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
          { id: 'mistral-large-4-0', thinkingOptions: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
          { id: 'deepseek-v4-1-flash-1017', thinkingOptions: [{ id: 'low' }, { id: 'high' }, { id: 'max' }] },
        ],
        opencode: [
          { id: 'mistral/zai-glm-5-3' },
          { id: 'mistral/zai-glm-5-3-flash' },
          { id: 'mistral/mistral-large-4' },
          { id: 'mistral/mistral-large-latest' },
          { id: 'mistral/deepseek-v4-1-flash-1017' },
          { id: 'alan/DeepSeek-V4.1-Flash' },
          { id: 'alan/mimo-v26-flash-mopd' },
          { id: 'alan/gpt-oss-120b' },
          { id: 'alan/mistral-small-4-119b' },
          { id: 'alan/ILAAS/.mistral-medium-latest' },
          { id: 'alan/gemma-4-31b' },
          { id: 'alan/qwen-3.8-27b' },
          { id: 'alan/mellum2.1-12b-instruct' },
        ],
      };
      return { provider, error: null, models: catalog[provider] ?? [] };
    },
  };

  const report = await runDoctor({ client: fakeClient, routes, routesFilePath: REPO_ROUTES_PATH });
  assert.equal(report.ok, true, JSON.stringify(report.issues, null, 2));
  assert.equal(report.issues.filter((i) => i.severity === 'error').length, 0);
});

test('compactAgent compacts router sessions in-place and switches backing provider without creating a new front agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-router-compact-'));
  try {
    const healthStore = createHealthStore({ filePath: join(dir, 'health.json') });
    const createdAgents = new Map();
    const archivedIds = [];
    const sentPrompts = [];
    const subscribers = new Set();
    let seq = 0;

    const fakeClient = {
      subscribe(fn) {
        subscribers.add(fn);
        return () => subscribers.delete(fn);
      },
      async listProviderModels(provider) {
        if (provider === 'opencode') return { provider, error: null, models: [{ id: 'mistral/mistral-large-latest' }] };
        if (provider === 'vibe') return { provider, error: null, models: [{ id: 'zai-glm-5-3', thinkingOptions: [{ id: 'high' }] }, { id: 'mistral-large-4-0', thinkingOptions: [{ id: 'high' }] }] };
        return { provider, error: `Provider ${provider} is disabled`, models: [] };
      },
      async listProviderModes(provider) {
        if (provider === 'vibe') return { provider, error: null, modes: [{ id: 'ask' }, { id: 'accept-edits' }, { id: 'auto-approve', isUnattended: true }] };
        return { provider, error: null, modes: [{ id: 'plan' }, { id: 'build' }, { id: 'orchestrator', isUnattended: true }] };
      },
      async createAgent(cfg) {
        seq += 1;
        const id = `backing-${seq}`;
        const agent = {
          id,
          provider: cfg.provider,
          model: cfg.model,
          effectiveThinkingOptionId: cfg.provider === 'vibe' ? 'high' : cfg.thinkingOptionId,
          currentModeId: cfg.modeId,
          workspaceId: cfg.workspaceId,
          cwd: cfg.cwd,
          status: 'idle',
          options: cfg.providerOptions,
          labels: cfg.labels ?? {},
          attachments: cfg.attachments,
        };
        createdAgents.set(id, agent);
        return agent;
      },
      async fetchAgent(id) {
        return { agent: createdAgents.get(id) };
      },
      async buildAgentForkContext() {
        return { attachment: { type: 'text', mimeType: 'text/plain', text: 'User: Hello\nAssistant: World' } };
      },
      async archiveAgent(id) {
        archivedIds.push(id);
      },
      async sendAgentMessage(agentId, text) {
        sentPrompts.push({ agentId, text });
        const emitStream = (event) => {
          for (const sub of subscribers) sub({ type: 'agent_stream', agentId, event });
        };
        queueMicrotask(() => {
          emitStream({ type: 'timeline', item: { id: `m-${sentPrompts.length}`, type: 'assistant_message', text: `Reply ${sentPrompts.length}` } });
          emitStream({ type: 'turn_completed' });
        });
      },
    };

    const engine = createRouterEngine({
      routesPath: REPO_ROUTES_PATH,
      healthStore,
      connectClient: async () => ({ client: fakeClient }),
      discoverAlanFn: async () => ['gpt-oss-120b'],
      gitStatusFn: async () => '## main',
      compactFn: async ({ onProgress }) => {
        onProgress('## Session Handover');
        return {
          text: '## Session Handover (Compacted)\nCompacted context ready.',
          compactedBy: 'alan/gpt-oss-120b',
          model: 'gpt-oss-120b',
        };
      },
    });

    const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
    const events = [];
    conn.onEvent((ev) => events.push(ev));

    await conn.send({
      type: 'session.open',
      requestId: 'open-1',
      sessionId: 'sess-c',
      history: 'skip',
      config: {
        cwd: '/workspace/paseo-container',
        env: { PASEO_AGENT_ID: 'front-c', PASEO_WORKSPACE_ID: 'ws-1' },
        mcpServers: {},
        settings: {},
        mode: 'router',
        persist: true,
      },
    });

    const waitTurnDone = () => new Promise((resolve) => {
      const off = conn.onEvent((ev) => {
        if (ev.type === 'session.turn' && ['completed', 'failed', 'canceled'].includes(ev.state)) {
          off();
          resolve(ev);
        }
      });
    });

    // Run turn 1 on OpenCode Mistral (pin first, then compact onto Vibe).
    await engine.compactAgent({
      agentId: 'front-c',
      targetProvider: 'opencode',
      targetModel: 'mistral/mistral-large-latest',
    });
    const t1 = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-c',
      prompt: { clientMessageId: 'm1', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'First task' }] } },
    });
    assert.equal((await t1).state, 'completed');
    assert.equal(createdAgents.get('backing-1').provider, 'opencode');

    // Run /compact + switch onto Vibe in-place on the router agent!
    const compactRes = await engine.compactAgent({
      agentId: 'front-c',
      targetProvider: 'vibe',
      targetModel: 'mistral-large-4-0',
    });
    assert.deepEqual(compactRes, {
      mode: 'in-place',
      agentId: 'front-c',
      compactedBy: 'alan/gpt-oss-120b',
      summary: '## Session Handover (Compacted)\nCompacted context ready.',
      provider: 'vibe',
      model: 'mistral-large-4-0',
    });
    assert.equal(archivedIds.includes('backing-1'), true);
    assert.ok(events.some((e) => e.type === 'timeline.item' && e.item.type === 'compaction' && e.item.status === 'completed'));
    assert.equal(events.findLast((e) => e.type === 'session.metrics').metrics[0].value, 'vibe/mistral-large-4-0 (default)');

    // Next turn runs on Vibe with compacted handover + Vibe inline instructions!
    const t2 = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-c',
      prompt: { clientMessageId: 'm2', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'Continue work' }] } },
    });
    assert.equal((await t2).state, 'completed');
    assert.equal(createdAgents.get('backing-2').provider, 'vibe');
    assert.equal(events.findLast((e) => e.type === 'session.metrics').metrics[0].value, 'vibe/mistral-large-4-0 (high)');
    assert.match(sentPrompts[1].text, /Session Handover \(Compacted\)/);
    assert.match(sentPrompts[1].text, /<session-instructions>/);

    // Concrete direct agent compaction creates replacement with compacted attachment and archives old agent.
    createdAgents.set('direct-opencode', {
      id: 'direct-opencode',
      provider: 'opencode',
      model: 'mistral/mistral-large-latest',
      currentModeId: 'orchestrator',
      workspaceId: 'ws-1',
      cwd: '/workspace/paseo-container',
      title: 'Direct OpenCode',
      status: 'idle',
      labels: {},
    });
    const progress = [];
    const release = engine.subscribeCompaction('direct-opencode', (event) => progress.push(event));
    const directRes = await engine.compactAgent({
      agentId: 'direct-opencode',
      targetProvider: 'vibe',
      targetModel: 'mistral-large-4-0',
    });
    release();
    assert.deepEqual(progress.map(({ trigger, status, text }) => [trigger, status, text]), [
      ['manual', 'loading', ''],
      ['manual', 'loading', '## Session Handover'],
      ['manual', 'completed', directRes.summary],
    ]);
    assert.equal(directRes.mode, 'replaced');
    assert.equal(directRes.previousAgentId, 'direct-opencode');
    assert.equal(directRes.compactedBy, 'alan/gpt-oss-120b');
    assert.equal(directRes.provider, 'vibe');
    assert.equal(archivedIds.includes('direct-opencode'), true);
    const replacement = createdAgents.get(directRes.agentId);
    assert.equal(replacement.attachments[0].contextKind, 'chat_history');
    assert.match(replacement.attachments[0].text, /Session Handover \(Compacted\)/);

    // Switching permissions on router ('full-access' -> 'ask') keeps Orchestrator agent and rotates backing to attended mode.
    const cfgRes = await engine.configureAgent({ agentId: 'front-c', permissions: 'ask' });
    assert.deepEqual(cfgRes, { agentId: 'front-c', permissions: 'ask', thinkingOptionId: null });
    assert.equal(archivedIds.includes('backing-2'), true);
    const permMetric = events.findLast((e) => e.type === 'session.metrics').metrics.find((m) => m.label === 'Permissions');
    assert.equal(permMetric.value, 'ask');

    const t3 = waitTurnDone();
    await conn.send({
      type: 'session.prompt',
      sessionId: 'sess-c',
      prompt: { clientMessageId: 'm3', delivery: 'auto', input: { type: 'message', content: [{ type: 'text', text: 'Run attended' }] } },
    });
    assert.equal((await t3).state, 'completed');
    const attendedBacking = [...createdAgents.values()].at(-1);
    assert.equal(attendedBacking.provider, 'vibe');
    assert.equal(attendedBacking.currentModeId, 'accept-edits');
    assert.deepEqual(attendedBacking.options, { auto_accept: false });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router retries clean terminal failures, honors the retry limit, and stops on interrupt or uncertain sends', async () => {
  for (const [retryLimit, failureMode, expectedSends, expectedState] of [
    [undefined, 'recover', 2, 'completed'],
    [0, 'transient', 1, 'failed'],
    [1, 'transient', 2, 'failed'],
    [1, 'interrupt', 1, 'canceled'],
    [1, 'uncertain', 1, 'failed'],
    [1, 'tool', 1, 'failed'],
  ]) {
    const dir = await mkdtemp(join(tmpdir(), 'paseo-retry-'));
    const routesPath = join(dir, 'routes.json');
    await writeFile(routesPath, JSON.stringify({
      router: { recovery: { transientRetries: retryLimit } },
      roles: { orchestrator: { candidates: [{ provider: 'opencode', model: 'mistral/glm' }] } },
    }));
    const events = [];
    let sends = 0;
    let timeline;
    const client = {
      async fetchAgent() { return { agent: { id: 'backing', status: 'idle' } }; },
      subscribeAgentTimeline(id, listener) {
        assert.equal(id, 'backing');
        timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      async sendAgentMessage() {
        sends += 1;
        if (failureMode === 'uncertain') throw new Error('lost send acknowledgment');
        if (failureMode === 'tool') {
          timeline({ type: 'timeline', item: { id: 'tool', type: 'tool_call', name: 'shell', status: 'completed' } });
        }
        timeline(sends === 2 && failureMode === 'recover'
          ? { type: 'turn_completed' }
          : { type: 'turn_failed', error: failureMode === 'interrupt'
            ? 'HTTP 503; retry after 1 minute; token=secret' : 'HTTP 503; token=secret' });
      },
    };
    const engine = createRouterEngine({ routesPath, connectClient: async () => ({ client }), discoverAlanFn: async () => [] });
    try {
      const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
      const done = new Promise((resolve) => conn.onEvent((event) => {
        events.push(event);
        if (event.item?.message?.startsWith('Retrying') && failureMode === 'interrupt') {
          void conn.send({ type: 'session.interrupt', sessionId: 'session', requestId: 'stop' });
        }
        if (event.type === 'session.turn' && event.state !== 'started') resolve(event.state);
      }));
      await conn.send({
        type: 'session.open', requestId: 'open', sessionId: 'session',
        config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
        persistence: { version: 1, data: {
          activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' },
        } },
      });
      await conn.send({
        type: 'session.prompt', sessionId: 'session',
        prompt: { clientMessageId: 'message', input: { type: 'message', content: [{ type: 'text', text: 'Task' }] } },
      });
      assert.equal(await done, expectedState, failureMode);
      assert.equal(sends, expectedSends, failureMode);
      const retries = events.flatMap(({ item }) => item?.message?.startsWith('Retrying') ? [item.message] : []);
      assert.deepEqual(retries, expectedSends === 2 || failureMode === 'interrupt'
        ? [`Retrying mistral/glm 1/${retryLimit ?? 5} (HTTP 503)`] : []);
    } finally {
      await engine.close();
      await rm(dir, { recursive: true, force: true });
    }
  }
});

for (const scenario of ['quiet wait', 'delegation', 'dropped stream', 'missed terminal', 'lost acknowledgment', 'unresolved send',
  'unready subscription', 'genuine failure', 'canceled wait', 'human question']) {
  test(`backing watchdog reconciles ${scenario}`, { timeout: 5_000 }, async () => {
    const dir = await mkdtemp(join(tmpdir(), 'paseo-watchdog-'));
    const routesPath = join(dir, 'routes.json');
    await writeFile(routesPath, JSON.stringify({
      router: { recovery: { stallTimeoutMs: 15 } },
      roles: { orchestrator: { candidates: [{ provider: 'opencode', model: 'mistral/glm' }] } },
    }));
    const events = [];
    const question = { id: 'human-question', kind: 'question', name: 'Question', input: {} };
    let status = 'idle';
    let pendingPermissions = [];
    let promptId;
    let stream;
    let sends = 0;
    let cancels = 0;
    let polls = 0;
    let lastError;
    const secondPoll = Promise.withResolvers();
    const snapshot = () => ({ id: 'backing', status, pendingPermissions, lastError });
    const client = {
      async fetchAgent() {
        const agent = snapshot();
        if (sends && ++polls === 2) secondPoll.resolve();
        return { agent };
      },
      async fetchAgentTimeline() {
        const entries = promptId && ['missed terminal', 'dropped stream', 'genuine failure'].includes(scenario) ? [
          { item: { type: 'tool_call', callId: `paseo-agent-message:${promptId}` } },
          { item: { type: 'assistant_message', messageId: 'reply', text: 'Recovered answer' } },
          { item: { type: 'tool_call', agentMessage: { event: 'message' } } },
          { item: { type: 'assistant_message', messageId: 'later-reply', text: 'Different turn' } },
        ] : [];
        return { agent: snapshot(), entries };
      },
      subscribeAgentTimeline(id, listener) {
        stream = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
        return Object.assign(() => {}, {
          ready: scenario === 'unready subscription' ? Promise.reject(new Error('subscription lost')) : Promise.resolve(),
        });
      },
      async sendAgentMessage(id, text, { messageId }) {
        sends += 1;
        promptId = messageId;
        if (scenario === 'lost acknowledgment') throw new Error('lost send acknowledgment');
        if (scenario === 'unresolved send') return new Promise(() => {});
        if (scenario === 'human question') pendingPermissions = [question];
        if (scenario === 'genuine failure') {
          status = 'error';
          lastError = 'HTTP 503 during execution';
        }
        if (['quiet wait', 'delegation', 'dropped stream', 'canceled wait', 'human question'].includes(scenario)) {
          status = 'running';
        }
        if (scenario === 'delegation') stream({
          type: 'timeline', item: { id: 'delegate', type: 'tool_call', name: 'wait_for_agents', status: 'running' },
        });
        return { deliveryStatus: 'queued' };
      },
      async cancelAgent(id) {
        assert.equal(id, 'backing');
        cancels += 1;
      },
      async respondToPermissionAndWait() {
        pendingPermissions = [];
      },
    };
    const engine = createRouterEngine({ routesPath, connectClient: async () => ({ client }), discoverAlanFn: async () => [] });
    try {
      const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
      const done = Promise.withResolvers();
      conn.onEvent((event) => {
        events.push(event);
        if (event.type === 'session.turn' && event.state !== 'started') done.resolve(event);
      });
      await conn.send({
        type: 'session.open', requestId: 'open', sessionId: 'session',
        config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
        persistence: { version: 1, data: {
          activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' },
        } },
      });
      await conn.send({
        type: 'session.prompt', sessionId: 'session',
        prompt: { clientMessageId: 'message', input: { type: 'message', content: [{ type: 'text', text: 'Task' }] } },
      });

      if (['quiet wait', 'delegation', 'dropped stream', 'canceled wait', 'human question'].includes(scenario)) {
        await secondPoll.promise;
        assert.equal(events.filter(({ type }) => type === 'session.turn').length, 1);
        if (scenario === 'canceled wait') {
          await conn.send({ type: 'session.interrupt', sessionId: 'session', requestId: 'stop' });
        } else {
          if (scenario === 'human question') {
            assert.deepEqual(events.filter(({ type }) => type === 'session.permission').map(({ request }) => request), [question]);
            await conn.send({
              type: 'session.permission', sessionId: 'session', permissionId: question.id, response: { behavior: 'allow' },
            });
          }
          status = 'idle';
          if (scenario !== 'dropped stream') stream({ type: 'turn_completed' });
        }
      }

      const terminal = await done.promise;
      assert.equal(sends, scenario === 'unready subscription' ? 0 : 1);
      if (scenario === 'canceled wait') {
        assert.equal(terminal.state, 'canceled');
        assert.equal(cancels, 1);
      } else if (['unresolved send', 'lost acknowledgment', 'unready subscription', 'genuine failure'].includes(scenario)) {
        assert.equal(terminal.state, 'failed');
        assert.match(terminal.error.message, {
          'unresolved send': /backing:.*prompt dispatch is unconfirmed.*daemon reports idle/,
          'lost acknowledgment': /backing:.*lost send acknowledgment.*daemon reports idle/,
          'unready subscription': /backing: subscription lost/,
          'genuine failure': /HTTP 503 during execution/,
        }[scenario]);
      } else {
        assert.equal(terminal.state, 'completed');
        if (scenario === 'missed terminal' || scenario === 'dropped stream') {
          assert.equal(events.filter(({ item }) => item?.text === 'Recovered answer').length, 1);
          assert.ok(!events.some(({ item }) => item?.text === 'Different turn'));
        }
      }
    } finally {
      await engine.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const useLegacyPermission of [false, true]) {
  test(`backing question acknowledgment preserves failed answers (legacy: ${useLegacyPermission})`, async () => {
    const request = {
      id: 'question', kind: 'question', name: 'Question',
      input: { questions: [{ question: 'Choose', options: [{ label: 'One' }], custom: true }] },
      metadata: { origin: 'opencode' },
    };
    const response = { behavior: 'allow', updatedInput: { answers: [['custom text']] } };
    let timeline;
    let attempts = 0;
    const confirming = Promise.withResolvers();
    const confirmed = Promise.withResolvers();
    let released = 0;
    let legacy;
    const client = {
      async fetchAgent() { return { agent: { id: 'backing', status: 'idle' } }; },
      subscribe(listener) { legacy = listener; return () => {}; },
      subscribeAgentTimeline(id, listener) {
        timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
        return Object.assign(() => { released += 1; }, { ready: Promise.resolve() });
      },
      async sendAgentMessage() {
        if (!useLegacyPermission) timeline({ type: 'permission_requested', request });
        legacy({ type: 'agent_permission_request', agentId: 'backing', request });
      },
      async respondToPermissionAndWait(agentId, requestId, answer) {
        assert.deepEqual([agentId, requestId, answer], ['backing', 'question', response]);
        if (++attempts === 1) throw new Error('transport failed');
        confirming.resolve();
        await confirmed.promise;
        return { agentId, requestId, resolution: answer };
      },
    };
    if (useLegacyPermission) {
      delete client.subscribeAgentTimeline;
      const respond = client.respondToPermissionAndWait;
      client.respondToPermission = async (...args) => {
        await respond(...args);
        queueMicrotask(() => legacy({ type: 'agent_permission_resolved', agentId: 'backing', requestId: 'question' }));
      };
      delete client.respondToPermissionAndWait;
      timeline = (event) => legacy({ type: 'agent_stream', agentId: 'backing', event });
    }
    const engine = createRouterEngine({ routesPath: REPO_ROUTES_PATH, connectClient: async () => ({ client }), discoverAlanFn: async () => [] });
    try {
      const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
      const events = [];
      let ready;
      const question = new Promise((resolve) => { ready = resolve; });
      const done = new Promise((resolve) => conn.onEvent((event) => {
        events.push(event);
        if (event.type === 'session.permission') ready(event.request);
        if (event.type === 'session.turn' && event.state === 'completed') resolve();
      }));
      await conn.send({
        type: 'session.open', requestId: 'open', sessionId: 'session',
        config: { cwd: import.meta.dirname, env: { PASEO_AGENT_ID: 'front' } },
        persistence: { version: 1, data: {
          activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' },
        } },
      });
      await conn.send({
        type: 'session.prompt', sessionId: 'session',
        prompt: { clientMessageId: 'message', input: { type: 'message', content: [{ type: 'text', text: 'Task' }] } },
      });
      assert.deepEqual(await question, request);
      assert.equal(events.filter(({ type }) => type === 'session.permission').length, 1);
      const reply = { type: 'session.permission', sessionId: 'session', permissionId: 'question', response };
      await assert.rejects(conn.send(reply), /did not confirm/);
      assert.equal(events.filter(({ type }) => type === 'session.permission_resolved').length, 0);
      const traces = () => events.filter(({ item }) => item?.id === 'question-answer:question');
      assert.deepEqual(traces(), []);
      const sending = conn.send(reply);
      await confirming.promise;
      assert.deepEqual(traces(), []);
      confirmed.resolve();
      await sending;
      assert.deepEqual(traces().map(({ type, sessionId, item }) => ({ type, sessionId, item })), [{
        type: 'timeline.item',
        sessionId: 'session',
        item: {
          id: 'question-answer:question',
          messageId: 'question-answer:question',
          type: 'user_message',
          text: 'Q: Choose\nA: custom text',
        },
      }]);
      assert.equal(events.filter(({ type }) => type === 'session.permission_resolved').length, 1);
      timeline({ type: 'turn_completed' });
      await done;
      assert.equal(released, useLegacyPermission ? 0 : 1);
      await assert.rejects(conn.send(reply), /no longer pending/);
      assert.equal(traces().length, 1);
    } finally {
      await engine.close();
    }
  });
}

test('Alan emits cumulative SSE text across chunk boundaries', async () => {
  resetAlanCacheForTest();
  const updates = [];
  const text = '## Summary\nThe session is ready to continue from the current workspace.';
  const chunks = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(0, 15) } }] })}\r\n\r\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(15) } }] })}\n\n`,
    'data: [DONE]\n\n',
  ].join('');
  const result = await compactSessionForHandover({
    routes: {},
    env: { ALAN_API_KEY: 'test-key' },
    onProgress: (update) => updates.push(update),
    fetchImpl: async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-oss-120b' }] });
      assert.equal(JSON.parse(init.body).stream, true);
      const body = new ReadableStream({
        start(controller) {
          const encoder = new TextEncoder();
          controller.enqueue(encoder.encode(chunks.slice(0, 37)));
          controller.enqueue(encoder.encode(chunks.slice(37)));
          controller.close();
        },
      });
      return new Response(body, { headers: { 'content-type': 'text/event-stream; charset=utf-8' } });
    },
  });
  assert.equal(result.text, text);
  assert.deepEqual(updates, [text.slice(0, 15), text, text]);
});

test('manual compaction blocks dispatch, can be canceled, and leaves the original agent usable', async () => {
  let entered;
  const started = new Promise((resolve) => { entered = resolve; });
  let creates = 0;
  const engine = createRouterEngine({
    routesPath: REPO_ROUTES_PATH,
    connectClient: async () => ({
      client: {
        async fetchAgent(id) { return { agent: { id, provider: 'opencode', cwd: import.meta.dirname, status: 'idle' } }; },
        async createAgent() { creates += 1; },
      },
    }),
    discoverAlanFn: async () => [],
    gitStatusFn: async () => '',
    compactFn: ({ onProgress, signal }) => {
      onProgress('Partial handover');
      entered();
      return new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  });
  try {
    const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
    const events = [];
    conn.onEvent((event) => events.push(event));
    await conn.send({
      type: 'session.open', sessionId: 'session', requestId: 'open',
      config: { cwd: import.meta.dirname, env: { PASEO_AGENT_ID: 'front' } },
    });
    const progress = [];
    const release = engine.subscribeCompaction('front', (event) => progress.push(event));
    const operation = engine.compactAgent({ agentId: 'front' });
    await started;
    await conn.send({
      type: 'session.prompt', sessionId: 'session',
      prompt: { clientMessageId: 'blocked', input: { type: 'message', content: [{ type: 'text', text: 'Task' }] } },
    });
    assert.equal(events.at(-1).result.type, 'failed');
    assert.equal(engine.cancelCompaction('front'), true);
    await assert.rejects(operation, { name: 'AbortError' });
    assert.equal(engine.cancelCompaction('front'), false);
    assert.deepEqual(progress.map(({ status, text }) => [status, text]), [
      ['loading', ''], ['loading', 'Partial handover'], ['canceled', 'Partial handover'],
    ]);
    assert.equal(creates, 0);
    release();
  } finally {
    await engine.close();
  }
});

test('shared router supports Codex and Antigravity quota pools, credentials, and Antigravity XERJ hook', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-router-shared-'));
  try {
    let clock = 1_700_000_000_000;
    const routes = {
      quotaPools: {
        codex: [{ provider: 'codex' }],
        'google-gemini': [{ provider: 'antigravity', modelPrefix: 'gemini-' }],
        'google-anthropic': [{ provider: 'antigravity', modelPrefix: 'claude-' }],
      },
    };
    const codexHome = join(dir, 'codex');
    const agyHome = join(dir, 'home');
    const env = { HOME: agyHome, CODEX_HOME: codexHome };
    const store = createHealthStore({ filePath: join(dir, 'health.json'), now: () => clock, env });

    await store.recordFailure(
      routes,
      { provider: 'antigravity', model: 'gemini-4-neon' },
      classifyFailure({ message: 'quota exhausted' }),
    );
    assert.equal((await store.isCandidateBlocked(routes, { provider: 'antigravity', model: 'gemini-4-hydrogen' })).scopeKey, 'pool:google-gemini');
    assert.equal((await store.isCandidateBlocked(routes, { provider: 'antigravity', model: 'claude-sonnet-5-5' })).blocked, false);

    // Fallback quota pools work even without explicit quotaPools entries.
    await store.recordFailure(
      {},
      { provider: 'antigravity', model: 'claude-sonnet-5-5' },
      classifyFailure({ message: 'quota exhausted' }),
    );
    assert.equal((await store.isCandidateBlocked({}, { provider: 'antigravity', model: 'claude-opus-5-5' })).scopeKey, 'pool:google-anthropic');

    // Auth cooldown on codex clears once credential file changes.
    await store.recordFailure(
      routes,
      { provider: 'codex', model: 'gpt-6.2-sol' },
      classifyFailure({ message: '401 Unauthorized' }),
    );
    assert.equal((await store.isCandidateBlocked(routes, { provider: 'codex', model: 'gpt-6.2-sol' })).blocked, true);
    const { mkdir } = await import('node:fs/promises');
    await mkdir(codexHome, { recursive: true });
    await writeFile(join(codexHome, 'auth.json'), '{"token":"fresh"}');
    assert.equal((await store.isCandidateBlocked(routes, { provider: 'codex', model: 'gpt-6.2-sol' })).blocked, false);

    // Antigravity XERJ hint injects guidance only for Antigravity and avoids duplicates.
    assert.equal(applyAntigravityXerjHint({ provider: 'opencode', appendSystemPrompt: [] }), undefined);
    const agy = applyAntigravityXerjHint({ provider: 'antigravity', appendSystemPrompt: ['Existing'] });
    assert.equal(agy.appendSystemPrompt.length, 2);
    assert.match(agy.appendSystemPrompt[1], /xerj_map/);
    assert.equal(applyAntigravityXerjHint({ provider: 'antigravity', appendSystemPrompt: agy.appendSystemPrompt }), undefined);
    const pluginSource = await readFile(resolve(import.meta.dirname, '../index.server.ts'), 'utf8');
    assert.match(pluginSource, /addHook\("agent\.open\.before"[\s\S]*applyAntigravityXerjHint/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('core.mjs and daemon-client.mjs honor PASEO_BOX_CONFIG_DIR and PASEO_SERVER_ENTRY', async () => {
  const { execFileSync } = await import('node:child_process');
  const coreUrl = new URL('../server/core.mjs', import.meta.url).href;
  const out = execFileSync(
    process.execPath,
    ['--input-type=module', '-e', `
      import { DEFAULT_CONFIG_DIR, DEFAULT_ROUTES_PATH, composeTaskPrompt } from ${JSON.stringify(coreUrl)};
      console.log(JSON.stringify({
        dir: DEFAULT_CONFIG_DIR,
        routes: DEFAULT_ROUTES_PATH,
        legacyOrch: composeTaskPrompt({
          selector: 'orchestrator',
          access: 'full-access',
          provider: 'opencode',
          prompt: 'hi',
          rolePromptPath: '/custom/prefix/paseo/roles/orchestrator.md',
        }),
        missingOrch: composeTaskPrompt({
          selector: 'orchestrator',
          access: 'plan',
          provider: 'opencode',
          prompt: 'hi',
        }),
      }));
    `],
    { env: { ...process.env, PASEO_BOX_CONFIG_DIR: '/custom/prefix/opt/paseo-box-config' }, encoding: 'utf8' },
  );
  const parsed = JSON.parse(out);
  assert.equal(parsed.dir, '/custom/prefix/opt/paseo-box-config/paseo');
  assert.equal(parsed.routes, '/custom/prefix/opt/paseo-box-config/paseo/routes.json');
  assert.match(parsed.legacyOrch, /^Read \/custom\/prefix\/opt\/paseo-box-config\/paseo\/orchestrator\.md and follow it for this session\./);
  assert.match(parsed.missingOrch, /^Read \/custom\/prefix\/opt\/paseo-box-config\/paseo\/orchestrator\.md and follow it for this session, subject to the current permission mode\./);

  const dir = await mkdtemp(join(tmpdir(), 'paseo-dc-env-'));
  try {
    const missingEntry = join(dir, 'nonexistent-entry');
    const dcUrl = new URL('../server/daemon-client.mjs', import.meta.url).href;
    const { connectLocalPaseoClient } = await import(dcUrl);
    await assert.rejects(
      () => connectLocalPaseoClient({ env: { PASEO_SERVER_ENTRY: missingEntry }, timeoutMs: 500 }),
      /Could not connect to the local Paseo daemon/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('router bridges ask_question tool calls and persists the answer', { timeout: 5_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-ask-question-'));
  try {
    const routesPath = join(dir, 'routes.json');
    await writeFile(routesPath, JSON.stringify({
      router: { recovery: { stallTimeoutMs: 25 } },
      roles: { orchestrator: { candidates: [{ provider: 'antigravity', model: 'gemini-4-neon' }] } },
    }));

    let timeline;
    const sent = [];
    let cancels = 0;
    const client = {
      async fetchAgent() { return { agent: { id: 'backing', status: 'running', pendingPermissions: [] } }; },
      subscribeAgentTimeline(id, listener) {
        timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
        return Object.assign(() => {}, { ready: Promise.resolve() });
      },
      async cancelAgent(id) {
        assert.equal(id, 'backing');
        cancels += 1;
        queueMicrotask(() => timeline({ type: 'turn_canceled' }));
      },
      async sendAgentMessage(id, text) {
        sent.push({ id, text });
        if (sent.length === 1) {
          queueMicrotask(() => {
            const call = {
              id: 'tc-1',
              callId: 'call-q1',
              type: 'tool_call',
              name: 'ask_question',
              status: 'running',
              detail: {
                type: 'unknown',
                input: {
                  questions: [
                    { question: 'Which environment?', options: ['Staging', 'Production'], is_multi_select: false },
                    { header: 'Features', question: 'Select modules', options: ['Auth', 'Billing'], is_multi_select: true },
                  ],
                },
              },
            };
            timeline({ type: 'timeline', item: call });
            // Duplicate running update for same callId should be deduplicated.
            timeline({ type: 'timeline', item: call });
          });
        } else if (sent.length === 2) {
          queueMicrotask(() => {
            timeline({ type: 'timeline', item: { id: 'm-final', type: 'assistant_message', text: 'Proceeding with Staging and Auth.' } });
            timeline({ type: 'turn_completed' });
          });
        }
        return { deliveryStatus: 'delivered' };
      },
    };

    const engine = createRouterEngine({
      routesPath,
      conversationDirectory: join(dir, 'conversation'),
      connectClient: async () => ({ client }),
      discoverAlanFn: async () => [],
    });
    try {
      const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
      const events = [];
      const permReady = Promise.withResolvers();
      const turnDone = Promise.withResolvers();
      conn.onEvent((ev) => {
        events.push(ev);
        if (ev.type === 'session.permission') permReady.resolve(ev.request);
        if (ev.type === 'session.turn' && ev.state !== 'started') turnDone.resolve(ev);
      });

      await conn.send({
        type: 'session.open',
        requestId: 'open-1',
        sessionId: 'sess',
        config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
        persistence: { version: 1, data: { activeBackingAgentId: 'backing', activeCandidate: { provider: 'antigravity', model: 'gemini-4-neon' } } },
      });
      await conn.send({
        type: 'session.prompt',
        sessionId: 'sess',
        prompt: { clientMessageId: 'p1', input: { type: 'message', content: [{ type: 'text', text: 'Deploy the app' }] } },
      });

      const req = await permReady.promise;
      const traceId = `question-answer:${req.id}`;
      assert.equal(req.id, 'ask-question:call-q1');
      assert.equal(req.name, 'ask_question');
      assert.equal(req.kind, 'question');
      assert.equal(req.title, 'Question');
      assert.deepEqual(req.input.questions, [
        { id: '0', header: 'Question 1', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Production' }], multiSelect: false, allowOther: true },
        { id: '1', header: 'Features', question: 'Select modules', options: [{ label: 'Auth' }, { label: 'Billing' }], multiSelect: true, allowOther: true },
      ]);
      // Only one permission emitted despite duplicate tool_call update.
      assert.equal(events.filter((e) => e.type === 'session.permission').length, 1);

      // Stall timer (25ms) must stay paused while waiting for user answer.
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(events.filter((e) => e.type === 'session.turn').length, 1);

      // Empty answer on allow rejects and keeps permission pending.
      await assert.rejects(
        conn.send({
          type: 'session.permission',
          sessionId: 'sess',
          permissionId: req.id,
          response: { behavior: 'allow', updatedInput: { answers: {} } },
        }),
        /non-empty answer/i,
      );
      assert.equal(events.filter((e) => e.type === 'session.permission_resolved').length, 0);
      assert.ok(!events.some(({ item }) => item?.id === traceId));

      // Valid answer cancels stuck tool call, delivers formatted reply to SAME backing agent, and completes turn.
      await conn.send({
        type: 'session.permission',
        sessionId: 'sess',
        permissionId: req.id,
        response: {
          behavior: 'allow',
          updatedInput: { answers: { 'Question 1': 'Staging', Features: 'Auth, Billing' } },
        },
      });

      const terminal = await turnDone.promise;
      assert.equal(terminal.state, 'completed');
      assert.equal(cancels, 1);
      assert.equal(sent.length, 2);
      assert.equal(sent[1].id, 'backing');
      assert.equal(
        sent[1].text,
        'Answers to your questions:\n\nWhich environment?\nStaging\n\nSelect modules\nAuth, Billing',
      );
      assert.equal(events.filter((e) => e.type === 'session.permission_resolved' && e.permissionId === req.id).length, 1);
      const trace = {
        id: traceId,
        messageId: traceId,
        type: 'user_message',
        text: 'Q: Which environment?\nA: Staging\n\nQ: Select modules\nA: Auth, Billing',
      };
      assert.deepEqual(events.filter(({ item }) => item?.id === traceId).map(({ type, sessionId, item }) => ({
        type, sessionId, item,
      })), [{ type: 'timeline.item', sessionId: 'sess', item: trace }]);

      await conn.send({ type: 'session.close', requestId: 'close', sessionId: 'sess' });
      await conn.send({
        type: 'session.open',
        requestId: 'reopen',
        sessionId: 'replayed',
        history: 'replay',
        config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
      });
      assert.deepEqual(events.filter(({ type, sessionId, item }) => (
        type === 'timeline.item' && sessionId === 'replayed' && item.id === traceId
      )).map(({ item }) => item), [trace]);
    } finally {
      await engine.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('synthetic ask_question handles deny, self-completion, and session.interrupt cleanup', { timeout: 5_000 }, async () => {
  for (const mode of ['deny', 'self-complete', 'interrupt']) {
    const dir = await mkdtemp(join(tmpdir(), `paseo-ask-${mode}-`));
    try {
      const routesPath = join(dir, 'routes.json');
      await writeFile(routesPath, JSON.stringify({
        roles: { orchestrator: { candidates: [{ provider: 'antigravity', model: 'gemini-4-neon' }] } },
      }));
      let timeline;
      const sent = [];
      const client = {
        async fetchAgent() { return { agent: { id: 'backing', status: 'running' } }; },
        subscribeAgentTimeline(id, listener) {
          timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        async cancelAgent() {
          queueMicrotask(() => timeline({ type: 'turn_canceled' }));
        },
        async sendAgentMessage(id, text) {
          sent.push(text);
          if (sent.length === 1) {
            queueMicrotask(() => timeline({
              type: 'timeline',
              item: {
                callId: 'c-1',
                type: 'tool_call',
                name: 'ask_question',
                status: 'running',
                detail: { type: 'unknown', input: { questions: [{ question: 'Continue?', options: ['Yes', 'No'] }] } },
              },
            }));
          } else if (sent.length === 2) {
            queueMicrotask(() => timeline({ type: 'turn_completed' }));
          }
          return { deliveryStatus: 'delivered' };
        },
      };
      const engine = createRouterEngine({ routesPath, connectClient: async () => ({ client }), discoverAlanFn: async () => [] });
      try {
        const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
        const events = [];
        const permReady = Promise.withResolvers();
        const turnDone = Promise.withResolvers();
        conn.onEvent((ev) => {
          events.push(ev);
          if (ev.type === 'session.permission') permReady.resolve(ev.request);
          if (ev.type === 'session.turn' && ev.state !== 'started') turnDone.resolve(ev);
        });
        await conn.send({
          type: 'session.open',
          requestId: 'open',
          sessionId: 'sess',
          config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
          persistence: { version: 1, data: { activeBackingAgentId: 'backing', activeCandidate: { provider: 'antigravity', model: 'gemini-4-neon' } } },
        });
        await conn.send({
          type: 'session.prompt',
          sessionId: 'sess',
          prompt: { clientMessageId: 'm1', input: { type: 'message', content: [{ type: 'text', text: 'Run' }] } },
        });

        const req = await permReady.promise;
        if (mode === 'deny') {
          await conn.send({
            type: 'session.permission',
            sessionId: 'sess',
            permissionId: req.id,
            response: { behavior: 'deny', message: 'Dismissed' },
          });
          assert.equal((await turnDone.promise).state, 'completed');
          assert.equal(sent[1], 'The user dismissed the question without selecting an option.');
        } else if (mode === 'self-complete') {
          timeline({ type: 'timeline', item: { callId: 'c-1', type: 'tool_call', name: 'ask_question', status: 'completed' } });
          timeline({ type: 'turn_completed' });
          assert.equal((await turnDone.promise).state, 'completed');
          assert.equal(sent.length, 1);
        } else {
          await conn.send({ type: 'session.interrupt', sessionId: 'sess', requestId: 'int-1' });
          assert.equal((await turnDone.promise).state, 'canceled');
        }
        assert.deepEqual(events.filter(({ type, sessionId, item }) => (
          type === 'timeline.item' && sessionId === 'sess' && item.id === `question-answer:${req.id}`
        )).map(({ item }) => item), mode === 'deny' ? [{
          id: `question-answer:${req.id}`,
          messageId: `question-answer:${req.id}`,
          type: 'user_message',
          text: 'Q: Continue?\nA: (Dismissed)',
        }] : []);
        assert.equal(
          events.filter((e) => e.type === 'session.permission_resolved' && e.permissionId === req.id).length,
          1,
          mode,
        );
      } finally {
        await engine.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test('deriveFallbackTitle and summarizeSessionTitle produce concise sanitized headings and fall back cleanly', async () => {
  assert.equal(deriveFallbackTitle('   \n\t '), null);
  assert.equal(
    deriveFallbackTitle('### Please can you help me fix the auth timeout bug in src/auth.ts. Also check tests.'),
    'Fix the auth timeout bug in src/auth.ts',
  );
  assert.equal(
    deriveFallbackTitle('> I need you to refactor the router provider permission bridge so it handles Antigravity questions cleanly'),
    'Refactor the router provider permission bridge so',
  );
  const longTitle = deriveFallbackTitle('Investigate memory leak in worker pool orchestration across multiple container instances');
  assert.ok(longTitle.length <= 50);
  assert.equal(longTitle, 'Investigate memory leak in worker pool');

  // Alan path: sanitizes quotes, markdown, Title: prefix, trailing punctuation, and extra lines.
  resetAlanCacheForTest();
  const titleFromAlan = await summarizeSessionTitle('Please help me fix the login timeout bug in auth.ts', {
    env: { ALAN_API_KEY: 'test-key' },
    fetchImpl: async (url, init) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-oss-120b' }] });
      const body = JSON.parse(init.body);
      assert.equal(body.max_tokens, 32);
      assert.equal(body.temperature, 0.2);
      return Response.json({
        choices: [{ message: { content: '  "Title: **Fix Login Timeout Bug**."\nSecond line ignored' } }],
      });
    },
  });
  assert.equal(titleFromAlan, 'Fix Login Timeout Bug');

  // Missing or placeholder ALAN_API_KEY falls back without hitting network.
  let fetchCalled = false;
  const placeholderFallback = await summarizeSessionTitle('Could you add unit tests for the compactor?', {
    env: { ALAN_API_KEY: 'replace_me' },
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('should not fetch');
    },
  });
  assert.equal(fetchCalled, false);
  assert.equal(placeholderFallback, 'Add unit tests for the compactor');

  // Alan error or empty response falls back cleanly.
  resetAlanCacheForTest();
  const errorFallback = await summarizeSessionTitle('Help me debug docker mount permissions', {
    env: { ALAN_API_KEY: 'test-key' },
    fetchImpl: async (url) => {
      if (url.endsWith('/models')) return Response.json({ data: [{ id: 'gpt-oss-120b' }] });
      return { ok: false, status: 503 };
    },
  });
  assert.equal(errorFallback, 'Debug docker mount permissions');
});

test('router summarizes first non-system user prompt asynchronously without blocking turn or overwriting manual rename', { timeout: 5_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'paseo-title-sum-'));
  try {
    const routesPath = join(dir, 'routes.json');
    await writeFile(routesPath, JSON.stringify({
      roles: { orchestrator: { candidates: [{ provider: 'opencode', model: 'mistral/glm' }] } },
    }));

    // Scenario A: Auto-title prefix gets replaced asynchronously without blocking turn 1, and turn 2 does not re-run.
    {
      let timeline;
      const updatedTitles = [];
      const summarizeCalls = [];
      const titleGate = Promise.withResolvers();
      const updateApplied = Promise.withResolvers();
      const firstPrompt = 'Please help me investigate why authentication sessions expire immediately after reload';
      const client = {
        async fetchAgent(id) {
          if (id === 'front') {
            return { agent: { id: 'front', title: 'Please help me investigate why authentication sessions expi…', status: 'idle' } };
          }
          return { agent: { id: 'backing', status: 'idle' } };
        },
        async updateAgent(id, updates) {
          updatedTitles.push({ id, ...updates });
          updateApplied.resolve();
        },
        subscribeAgentTimeline(id, listener) {
          timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        async sendAgentMessage() {
          queueMicrotask(() => {
            timeline({ type: 'timeline', item: { id: 'a', type: 'assistant_message', text: 'Ok' } });
            timeline({ type: 'turn_completed' });
          });
          return { deliveryStatus: 'delivered' };
        },
      };
      const engine = createRouterEngine({
        routesPath,
        connectClient: async () => ({ client }),
        discoverAlanFn: async () => [],
        summarizeTitle: async (text) => {
          summarizeCalls.push(text);
          await titleGate.promise;
          return 'Fix Auth Session Expiry';
        },
      });
      try {
        const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
        const events = [];
        conn.onEvent((ev) => events.push(ev));
        const waitTurn = () => new Promise((resolve) => {
          const off = conn.onEvent((ev) => {
            if (ev.type === 'session.turn' && ev.state !== 'started') {
              off();
              resolve(ev);
            }
          });
        });

        await conn.send({
          type: 'session.open',
          requestId: 'open',
          sessionId: 'sess-a',
          config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
          persistence: { version: 1, data: { activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' } } },
        });

        const t1 = waitTurn();
        await conn.send({
          type: 'session.prompt',
          sessionId: 'sess-a',
          prompt: { clientMessageId: 'u1', input: { type: 'message', content: [{ type: 'text', text: firstPrompt }] } },
        });
        // Turn 1 finishes even while title summarization is still pending!
        assert.equal((await t1).state, 'completed');
        assert.equal(updatedTitles.length, 0);
        const persisted = events.findLast((e) => e.type === 'session.persistence').persistence;
        assert.equal(persisted.data.titleSummarized, true);

        // Release async summarization and verify updateAgent is called.
        titleGate.resolve();
        await updateApplied.promise;
        assert.deepEqual(updatedTitles, [{ id: 'front', name: 'Fix Auth Session Expiry' }]);
        assert.equal(summarizeCalls.length, 1);

        // Turn 2 must NOT re-trigger summarization.
        const t2 = waitTurn();
        await conn.send({
          type: 'session.prompt',
          sessionId: 'sess-a',
          prompt: { clientMessageId: 'u2', input: { type: 'message', content: [{ type: 'text', text: 'Now add tests' }] } },
        });
        assert.equal((await t2).state, 'completed');
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(summarizeCalls.length, 1);
      } finally {
        await engine.close();
      }
    }

    // Scenario B: Manual user rename is preserved (never overwritten).
    {
      let timeline;
      const updatedTitles = [];
      const fetchedFront = Promise.withResolvers();
      const client = {
        async fetchAgent(id) {
          if (id === 'front') {
            fetchedFront.resolve();
            return { agent: { id: 'front', title: 'My Custom Session Name', status: 'idle' } };
          }
          return { agent: { id: 'backing', status: 'idle' } };
        },
        async updateAgent(id, updates) {
          updatedTitles.push({ id, ...updates });
        },
        subscribeAgentTimeline(id, listener) {
          timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        async sendAgentMessage() {
          queueMicrotask(() => timeline({ type: 'turn_completed' }));
          return { deliveryStatus: 'delivered' };
        },
      };
      const engine = createRouterEngine({
        routesPath,
        connectClient: async () => ({ client }),
        discoverAlanFn: async () => [],
        summarizeTitle: async () => 'Auto Generated Title',
      });
      try {
        const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
        const t1 = new Promise((resolve) => {
          const off = conn.onEvent((ev) => {
            if (ev.type === 'session.turn' && ev.state !== 'started') {
              off();
              resolve(ev);
            }
          });
        });
        await conn.send({
          type: 'session.open',
          requestId: 'open',
          sessionId: 'sess-b',
          config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
          persistence: { version: 1, data: { activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' } } },
        });
        await conn.send({
          type: 'session.prompt',
          sessionId: 'sess-b',
          prompt: { clientMessageId: 'u1', input: { type: 'message', content: [{ type: 'text', text: 'Investigate caching bug' }] } },
        });
        assert.equal((await t1).state, 'completed');
        await fetchedFront.promise;
        await new Promise((r) => setTimeout(r, 20));
        assert.deepEqual(updatedTitles, []);
      } finally {
        await engine.close();
      }
    }

    // Scenario C: System messages never trigger title summarization.
    {
      let timeline;
      const summarizeCalls = [];
      const client = {
        async fetchAgent() { return { agent: { id: 'backing', status: 'idle' } }; },
        async updateAgent() {},
        subscribeAgentTimeline(id, listener) {
          timeline = (event) => listener({ type: 'agent_stream', payload: { agentId: id, event } });
          return Object.assign(() => {}, { ready: Promise.resolve() });
        },
        async sendAgentMessage() {
          queueMicrotask(() => timeline({ type: 'turn_completed' }));
          return { deliveryStatus: 'delivered' };
        },
      };
      const engine = createRouterEngine({
        routesPath,
        connectClient: async () => ({ client }),
        discoverAlanFn: async () => [],
        summarizeTitle: async (text) => {
          summarizeCalls.push(text);
          return 'Should Not Run';
        },
      });
      try {
        const conn = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
        const t1 = new Promise((resolve) => {
          const off = conn.onEvent((ev) => {
            if (ev.type === 'session.turn' && ev.state !== 'started') {
              off();
              resolve(ev);
            }
          });
        });
        await conn.send({
          type: 'session.open',
          requestId: 'open',
          sessionId: 'sess-c',
          config: { cwd: dir, env: { PASEO_AGENT_ID: 'front' } },
          persistence: { version: 1, data: { activeBackingAgentId: 'backing', activeCandidate: { provider: 'opencode', model: 'mistral/glm' } } },
        });
        await conn.send({
          type: 'session.prompt',
          sessionId: 'sess-c',
          prompt: { clientMessageId: 'sys-1', input: { type: 'message', content: [{ type: 'text', text: '<paseo-system version="1" kind="agent-message">\nNotice\n</paseo-system>' }] } },
        });
        assert.equal((await t1).state, 'completed');
        await new Promise((r) => setTimeout(r, 20));
        assert.equal(summarizeCalls.length, 0);
      } finally {
        await engine.close();
      }
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
