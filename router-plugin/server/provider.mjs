import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import {
  compactSessionForHandover,
  DEFAULT_COMPACTOR_CANDIDATES,
  discoverAlanModelIds,
  rankAlanCompactorModels,
  summarizeSessionTitle,
} from './alan-compactor.mjs';
import {
  bounded,
  childMode,
  childOptions,
  composeTaskPrompt,
  DEFAULT_CATALOG_TIMEOUT_MS,
  DEFAULT_ROUTES_PATH,
  DEFAULT_TIMEOUT_MS,
  isFullAccess,
  isUnattended,
  loadRolePrompt,
  matchCatalogModel,
  PARENT_LABEL,
  PROVIDERS_WITHOUT_SYSTEM_PROMPT,
  routeCandidates,
  ROUTER_FRONT_LABEL,
  ROUTER_ROLE_LABEL,
  ROLE_FINISH_KEY,
  unavailableMode,
} from './core.mjs';
import { connectLocalPaseoClient } from './daemon-client.mjs';
import { classifyFailure, parseRetryAfterMs, summarizeRetryError, transientRetryCount } from './errors.mjs';
import { appendConversation, conversationFile, prepareConversationDirectory, readConversation, recoverConversation } from './conversation.mjs';

const execFileAsync = promisify(execFile);

export const ROUTER_PROVIDER_ID = 'router';
export const ROUTER_CAPABILITIES = [
  'prompt.message',
  'session.configure',
  'session.persistence',
  'session.archive',
  'session.metrics',
  'permission',
];

const ROUTER_THINKING_OPTIONS = [
  { id: 'low', label: 'Low' },
  { id: 'medium', label: 'Medium' },
  { id: 'high', label: 'High' },
  { id: 'xhigh', label: 'Extra High' },
  { id: 'max', label: 'Max' },
];

const ROUTER_MODELS = [
  {
    id: 'orchestrator',
    label: 'Orchestrator',
    description: 'Single resilient orchestrator entry point with automatic failover and free Alan session compaction.',
    isDefault: true,
    isSelectable: true,
    thinkingOptions: ROUTER_THINKING_OPTIONS,
  },
];

const ROUTER_MODES = [
  {
    id: 'orchestrator',
    label: 'Orchestrator',
    description: 'Plan and coordinate scoped work across specialist subagents with automatic failover and free Alan handover compaction.',
    isUnattended: true,
  },
  {
    id: 'build',
    label: 'Build',
    description: 'Implement changes directly on the resilient fallback chain with automatic failover and free Alan handover compaction.',
    isUnattended: true,
  },
  {
    id: 'plan',
    label: 'Plan',
    description: 'Inspect and plan in attended read-only mode on the resilient fallback chain.',
    isUnattended: false,
  },
];

function isValidRouterMode(mode) {
  return mode === 'orchestrator' || mode === 'build' || mode === 'plan' || mode === 'router';
}

function normalizeRouterMode(mode) {
  if (mode === 'plan') return 'plan';
  if (mode === 'build') return 'build';
  return 'orchestrator';
}

const ALLOWED_DETAIL_TYPES = new Set([
  'shell', 'read', 'edit', 'write', 'search', 'fetch',
  'worktree_setup', 'sub_agent', 'plain_text', 'plan', 'unknown',
]);

async function loadRoutes(routesPath) {
  return JSON.parse(await readFile(routesPath, 'utf8'));
}

async function loadDaemonPolicyText(env = process.env) {
  try {
    const home = env.PASEO_HOME?.trim() || `${env.HOME}/.paseo`;
    const cfg = JSON.parse(await readFile(`${home}/config.json`, 'utf8'));
    return typeof cfg?.daemon?.appendSystemPrompt === 'string' && cfg.daemon.appendSystemPrompt.trim()
      ? cfg.daemon.appendSystemPrompt.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

async function readGitStatusSummary(cwd) {
  if (!cwd) return undefined;
  try {
    const { stdout } = await execFileAsync('git', ['status', '--short', '--branch'], {
      cwd,
      timeout: 3_000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function extractPromptText(prompt) {
  if (!prompt?.input) return '';
  if (prompt.input.type === 'command') {
    return `/${prompt.input.name}${prompt.input.arguments ? ` ${prompt.input.arguments}` : ''}`.trim();
  }
  const chunks = [];
  for (const part of prompt.input.content ?? []) {
    if (part.type === 'text' && part.text) chunks.push(part.text);
    else if (part.type === 'uploaded_file') chunks.push(`[Attached file: ${part.fileName} (${part.path})]`);
    else if (part.type === 'github_pr' || part.type === 'forge_change_request') {
      chunks.push(`[Change request #${part.number}: ${part.title} (${part.url})]\n${part.body ?? ''}`);
    } else if (part.type === 'github_issue' || part.type === 'forge_issue') {
      chunks.push(`[Issue #${part.number}: ${part.title} (${part.url})]\n${part.body ?? ''}`);
    } else if (part.type === 'review') {
      chunks.push(`[Review comments in ${part.cwd} (${part.comments?.length ?? 0} comments)]`);
    }
  }
  return chunks.join('\n\n').trim();
}

function sanitizeToolDetail(item) {
  const detail = item?.detail;
  if (detail && typeof detail === 'object' && ALLOWED_DETAIL_TYPES.has(detail.type)) {
    return detail;
  }
  return {
    type: 'plain_text',
    label: typeof item?.name === 'string' ? item.name : 'tool',
    text: typeof item?.summary === 'string' ? item.summary : undefined,
  };
}

function mapStreamItemToProviderItem(backingAgentId, raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = `${backingAgentId}:${raw.id ?? raw.callId ?? raw.messageId ?? randomUUID()}`;
  switch (raw.type) {
    case 'assistant_message':
      return {
        id,
        type: 'assistant_message',
        text: typeof raw.text === 'string' ? raw.text : '',
        ...(typeof raw.messageId === 'string' ? { messageId: `${backingAgentId}:${raw.messageId}` } : {}),
      };
    case 'reasoning':
      return {
        id,
        type: 'reasoning',
        text: typeof raw.text === 'string' ? raw.text : '',
      };
    case 'tool_call': {
      const status = raw.status === 'failed' || raw.status === 'completed' || raw.status === 'canceled'
        ? raw.status
        : 'running';
      const base = {
        id,
        type: 'tool_call',
        callId: `${backingAgentId}:${raw.callId ?? raw.id ?? randomUUID()}`,
        name: typeof raw.name === 'string' && raw.name ? raw.name : 'tool',
        detail: sanitizeToolDetail(raw),
      };
      return status === 'failed'
        ? { ...base, status: 'failed', error: raw.error ?? 'Tool failed' }
        : { ...base, status, error: null };
    }
    case 'todo':
      if (!Array.isArray(raw.items)) return null;
      return {
        id,
        type: 'todo',
        items: raw.items.map((it) => ({
          text: String(it?.text ?? ''),
          completed: Boolean(it?.completed),
          ...(typeof it?.id === 'string' ? { id: it.id } : {}),
          ...(it?.status ? { status: it.status } : {}),
        })),
      };
    case 'error':
      return {
        id,
        type: 'error',
        message: typeof raw.message === 'string' ? raw.message : 'Error',
      };
    case 'notification':
      return {
        id,
        type: 'notification',
        level: ['info', 'warning', 'error'].includes(raw.level) ? raw.level : 'info',
        message: typeof raw.message === 'string' ? raw.message : '',
      };
    default:
      return null;
  }
}

function summarizeToolCall(raw) {
  const detail = raw?.detail;
  if (!detail || typeof detail !== 'object') return '';
  if (detail.type === 'shell') return `${detail.command ?? ''}${detail.exitCode != null ? ` (exit ${detail.exitCode})` : ''}`;
  if (detail.type === 'edit' || detail.type === 'write' || detail.type === 'read') return detail.filePath ?? '';
  if (detail.type === 'search') return detail.query ?? '';
  if (detail.type === 'plain_text') return detail.text ?? detail.label ?? '';
  return '';
}

const TERMINAL_TOOL_STATUSES = new Set(['completed', 'failed', 'canceled']);

function normalizeAskQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  return rawQuestions
    .filter((q) => q && typeof q.question === 'string' && q.question.trim())
    .map((q, idx) => ({
      id: String(idx),
      header: typeof q.header === 'string' && q.header.trim() ? q.header.trim() : `Question ${idx + 1}`,
      question: q.question.trim(),
      options: (Array.isArray(q.options) ? q.options : []).map((o) => (typeof o === 'string' ? { label: o } : o)),
      multiSelect: q.is_multi_select === true || q.multiSelect === true,
      allowOther: true,
    }));
}

function extractAskQuestionAnswer(answers, q, idx) {
  if (!answers) return '';
  const val = Array.isArray(answers)
    ? answers[idx]
    : (typeof answers === 'object' ? (answers[q.header] ?? answers[q.question] ?? answers[q.id]) : undefined);
  if (Array.isArray(val)) return val.map((v) => String(v ?? '').trim()).filter(Boolean).join(', ');
  return typeof val === 'string' ? val.trim() : '';
}

function formatQuestionTrace(questions, response) {
  if (!questions?.length) return null;
  if (response?.behavior === 'deny') {
    return questions.map((q) => `Q: ${q.question}\nA: (Dismissed)`).join('\n\n');
  }
  if (response?.behavior !== 'allow') return null;
  const answers = response.updatedInput?.answers;
  return questions.map((q, idx) => {
    const answer = extractAskQuestionAnswer(answers, q, idx);
    return `Q: ${q.question}\nA: ${answer || '(No answer)'}`;
  }).join('\n\n');
}

function emitQuestionTrace(session, permissionId, questions, response) {
  const text = formatQuestionTrace(questions, response);
  if (!text) return;
  const id = `question-answer:${permissionId}`;
  session.emitConversation({ id, messageId: id, type: 'user_message', text });
}

function formatAskQuestionReply(questions, response) {
  if (response?.behavior === 'deny') {
    return 'The user dismissed the question without selecting an option.';
  }
  const answers = response?.updatedInput?.answers;
  const formatted = questions.map((q, idx) => ({
    question: q.question,
    answer: extractAskQuestionAnswer(answers, q, idx),
  }));
  if (!formatted.some((entry) => entry.answer)) {
    throw new Error('At least one non-empty answer is required.');
  }
  return `Answers to your questions:\n\n${formatted.map((entry) => `${entry.question}\n${entry.answer}`).join('\n\n')}`;
}

function isDefaultOrAutoTitle(currentTitle, userText) {
  const trimmed = typeof currentTitle === 'string' ? currentTitle.trim() : '';
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase();
  if (lower === 'orchestrator router' || lower === 'untitled session') return true;
  const normalizedPrompt = String(userText ?? '').replace(/\s+/g, ' ').trim();
  if (!normalizedPrompt) return false;
  const normalizedTitle = trimmed.replace(/\s+/g, ' ').replace(/(?:\.\.\.|…)$/, '').trim();
  return Boolean(normalizedTitle) && normalizedPrompt.startsWith(normalizedTitle);
}

function normalizePersistence(raw) {
  if (!raw || raw.version !== 1 || !raw.data || typeof raw.data !== 'object') {
    return {
      mode: 'orchestrator',
      permissions: 'full-access',
      thinkingOptionId: null,
      activeBackingAgentId: null,
      activeCandidate: null,
      contextUsage: null,
      pinnedCandidate: null,
      pendingHandover: null,
      backingHistory: [],
      childAgentIds: [],
      turnLedger: [],
      titleSummarized: false,
    };
  }
  const d = raw.data;
  const usage = d.contextUsage;
  const mode = normalizeRouterMode(d.mode);
  return {
    mode,
    permissions: d.permissions === 'ask' || d.permissions === 'full-access'
      ? d.permissions
      : (mode === 'plan' ? 'ask' : 'full-access'),
    thinkingOptionId: typeof d.thinkingOptionId === 'string' && d.thinkingOptionId ? d.thinkingOptionId : null,
    activeBackingAgentId: typeof d.activeBackingAgentId === 'string' ? d.activeBackingAgentId : null,
    activeCandidate: d.activeCandidate && typeof d.activeCandidate === 'object' ? d.activeCandidate : null,
    contextUsage: Number.isFinite(usage?.contextWindowUsedTokens) ? {
      contextWindowUsedTokens: usage.contextWindowUsedTokens,
      contextWindowMaxTokens: Number.isFinite(usage.contextWindowMaxTokens) ? usage.contextWindowMaxTokens : undefined,
    } : null,
    pinnedCandidate: d.pinnedCandidate && typeof d.pinnedCandidate === 'object' ? d.pinnedCandidate : null,
    pendingHandover: d.pendingHandover && typeof d.pendingHandover === 'object' && typeof d.pendingHandover.text === 'string'
      ? d.pendingHandover
      : null,
    backingHistory: Array.isArray(d.backingHistory) ? d.backingHistory.slice(-20) : [],
    childAgentIds: Array.isArray(d.childAgentIds) ? d.childAgentIds.slice(-40) : [],
    turnLedger: Array.isArray(d.turnLedger) ? d.turnLedger.slice(-20) : [],
    titleSummarized: d.titleSummarized === true,
  };
}

export function createRouterEngine({
  routesPath = process.env.PASEO_ROLE_ROUTES ?? DEFAULT_ROUTES_PATH,
  healthStore,
  connectClient = () => connectLocalPaseoClient({ reconnect: true }),
  compactFn = compactSessionForHandover,
  discoverAlanFn = discoverAlanModelIds,
  summarizeTitle = summarizeSessionTitle,
  fetchImpl,
  gitStatusFn = readGitStatusSummary,
  policyLoader = loadDaemonPolicyText,
  conversationDirectory,
  env = process.env,
} = {}) {
  let daemonClientPromise = null;
  let daemonClient = null;
  const sessions = new Map();
  const backingToSession = new Map();
  const childToSession = new Map();
  const finishingRoles = new Set();
  const compactions = new Map();
  const compactionListeners = new Map();

  function subscribeCompaction(agentId, listener) {
    const listeners = compactionListeners.get(agentId) ?? new Set();
    listeners.add(listener);
    compactionListeners.set(agentId, listeners);
    const current = compactions.get(agentId);
    if (current?.event) listener(current.event);
    return () => {
      listeners.delete(listener);
      if (!listeners.size) compactionListeners.delete(agentId);
    };
  }

  function cancelCompaction(agentId) {
    const operation = compactions.get(agentId);
    if (!operation || operation.committing || operation.controller.signal.aborted) return false;
    operation.controller.abort();
    return true;
  }

  async function runCompaction(agentId, trigger, work) {
    if (compactions.has(agentId)) throw new Error('Session compaction is already running.');
    const controller = new AbortController();
    const id = `router-compact:${randomUUID()}`;
    const settled = Promise.withResolvers();
    const operation = { controller, event: null, committing: false, settled: settled.promise };
    compactions.set(agentId, operation);
    const publish = (status, text) => {
      operation.event = { id, agentId, trigger, status, text };
      for (const listener of compactionListeners.get(agentId) ?? []) listener(operation.event);
    };
    const session = findSessionByAgentId(agentId);
    const markTimeline = (status) => session?.emit?.({
      type: 'timeline.item',
      sessionId: session.id,
      item: { id, type: 'compaction', status, trigger },
    });
    try {
      publish('loading', '');
      markTimeline('loading');
      const result = await work({
        signal: controller.signal,
        onProgress: (text) => publish('loading', text),
        commit: () => {
          controller.signal.throwIfAborted();
          operation.committing = true;
        },
      });
      controller.signal.throwIfAborted();
      publish('completed', result.summary ?? result.text);
      return result;
    } catch (error) {
      publish(controller.signal.aborted ? 'canceled' : 'failed', operation.event?.text ?? '');
      throw error;
    } finally {
      compactions.delete(agentId);
      settled.resolve();
      markTimeline('completed');
    }
  }

  async function getClient() {
    if (daemonClient) return daemonClient;
    if (!daemonClientPromise) {
      daemonClientPromise = connectClient()
        .then((res) => {
          daemonClient = res.client ?? res;
          return daemonClient;
        })
        .catch((err) => {
          daemonClientPromise = null;
          throw err;
        });
    }
    return daemonClientPromise;
  }

  function isBackingAgent(session, agentId) {
    if (!session || !agentId) return false;
    return agentId === session.state.activeBackingAgentId
      || session.state.backingHistory.includes(agentId)
      || backingToSession.get(agentId) === session;
  }

  function registerBacking(session, backingAgentId) {
    if (!backingAgentId) return;
    backingToSession.set(backingAgentId, session);
    childToSession.delete(backingAgentId);
    session.state.childAgentIds = session.state.childAgentIds.filter((id) => id !== backingAgentId);
    session.state.activeBackingAgentId = backingAgentId;
    session.state.contextUsage = null;
    if (!session.state.backingHistory.includes(backingAgentId)) {
      session.state.backingHistory.push(backingAgentId);
      if (session.state.backingHistory.length > 20) {
        session.state.backingHistory = session.state.backingHistory.slice(-20);
      }
    }
  }

  function trackChildForBacking(parentAgentId, childId, frontAgentId) {
    let session = parentAgentId ? backingToSession.get(parentAgentId) : undefined;
    if (!session && frontAgentId) {
      for (const s of sessions.values()) {
        if (s.frontAgentId === frontAgentId) {
          session = s;
          break;
        }
      }
    }
    if (!session || !childId) return false;
    // Backing orchestrators are created by the front router agent, never tracked as specialist children.
    if (parentAgentId === session.frontAgentId || isBackingAgent(session, childId)) {
      return false;
    }
    if (!session.state.childAgentIds.includes(childId)) {
      session.state.childAgentIds.push(childId);
    }
    childToSession.set(childId, { session, spawnedByBackingId: parentAgentId });
    session.emitPersistence();
    return true;
  }

  async function handleChildTurnFinished(childAgent, outcome) {
    const childId = childAgent?.id;
    const tracked = childToSession.get(childId);
    const parentId = childAgent?.parentAgentId;
    const registration = childAgent?.metadata?.[ROLE_FINISH_KEY];
    const cliRole = registration !== undefined;
    if (cliRole && (!parentId || registration !== parentId || finishingRoles.has(childId))) return;

    const session = tracked?.session ?? backingToSession.get(parentId)
      ?? (cliRole ? [...sessions.values()].find((candidate) => (
        candidate.workspaceId === childAgent.workspaceId && isBackingAgent(candidate, parentId)
      )) : undefined);
    const currentBackingId = session?.state.activeBackingAgentId;
    if (isBackingAgent(session, childId)) return;
    // The daemon already notifies the original parent for its native agent tools.
    if (!cliRole && (!tracked || !currentBackingId || currentBackingId === tracked.spawnedByBackingId)) return;
    // Queue CLI notices through the router so the active backing receives them in turn order.
    const recipientId = cliRole ? session?.frontAgentId ?? currentBackingId ?? parentId : currentBackingId;
    if (!recipientId) return;

    if (cliRole) finishingRoles.add(childId);
    try {
      const operation = cliRole ? compactions.get(recipientId) : undefined;
      if (operation) await operation.settled;
      const client = await getClient();
      const summary = [
        `[Router child handoff] Child agent ${childId} (${childAgent.title ?? 'specialist'}, ${childAgent.provider}) finished with outcome: ${outcome?.kind ?? 'unknown'}.`,
        outcome?.kind === 'failed' && outcome.error?.message ? `Error: ${outcome.error.message}` : '',
        'Inspect this child via Paseo if its output is needed for the current task.',
      ].filter(Boolean).join('\n');
      await client.sendAgentMessage(recipientId, summary, {
        sourceAgentId: cliRole ? childId : session.frontAgentId ?? currentBackingId,
        ...(cliRole ? { messageId: `router-role-finish:${childId}` } : {}),
      });
      if (cliRole) await client.setAgentMetadata(childId, { [ROLE_FINISH_KEY]: false });
    } catch {
      // Do not resend a notification whose dispatch outcome may be unknown.
      return;
    }
    finishingRoles.delete(childId);
  }

  async function archiveBackingSilently(client, agentId) {
    if (!agentId) return;
    if (typeof client.cancelAgent === 'function') await client.cancelAgent(agentId).catch(() => {});
    if (typeof client.archiveAgent !== 'function') return;
    try {
      // The daemon cascades an archive to the backing agent's specialists.
      if (typeof client.fetchAgents === 'function') {
        const { entries } = await client.fetchAgents({
          includeBackground: true,
          filter: { labels: { [PARENT_LABEL]: agentId } },
          page: { limit: 1 },
          timeout: 5_000,
        });
        if (entries.length) return;
      }
      await client.archiveAgent(agentId);
    } catch {
      // Keep the hidden backing when its children could not be checked.
    }
  }

  async function closeDaemonClient() {
    const c = daemonClient;
    daemonClient = null;
    daemonClientPromise = null;
    if (c?.close) await c.close().catch(() => {});
  }

  function findSessionByAgentId(agentId) {
    if (!agentId) return undefined;
    if (sessions.has(agentId)) return sessions.get(agentId);
    for (const s of sessions.values()) {
      if (s.frontAgentId === agentId) return s;
    }
    return undefined;
  }

  async function readForkHistoryText(client, agentId) {
    if (!agentId) return undefined;
    if (typeof client.buildAgentForkContext === 'function') {
      try {
        const res = await bounded(() => client.buildAgentForkContext(agentId), 10_000);
        if (typeof res?.attachment?.text === 'string' && res.attachment.text.trim()) {
          return res.attachment.text.trim();
        }
      } catch {
        // Fall through to timeline fetch.
      }
    }
    if (typeof client.fetchAgentTimeline === 'function') {
      try {
        const page = await bounded(
          () => client.fetchAgentTimeline(agentId, { direction: 'tail', limit: 40, wholeTurns: true }),
          10_000,
        );
        const lines = [];
        for (const row of page?.entries ?? []) {
          const item = row?.item;
          if (!item) continue;
          if (item.type === 'user_message' && item.text) lines.push(`User: ${item.text}`);
          else if (item.type === 'assistant_message' && item.text) lines.push(`Assistant: ${item.text}`);
          else if (item.type === 'tool_call') lines.push(`Tool ${item.name} [${item.status}]: ${summarizeToolCall(item)}`);
        }
        if (lines.length) return lines.join('\n\n');
      } catch {
        // Ignore timeline errors.
      }
    }
    return undefined;
  }

  async function compactAgent(input) {
    const session = findSessionByAgentId(input.agentId);
    if (session?.pendingTurns) throw new Error('Wait for the current turn before compacting.');
    return runCompaction(input.agentId, 'manual', (operation) => compactAgentImpl(input, operation));
  }

  async function compactAgentImpl({
    agentId,
    targetProvider,
    targetModel,
    targetModeId,
    thinkingOptionId,
    archiveOld = true,
  }, { signal, onProgress, commit }) {
    const routes = await loadRoutes(routesPath).catch(() => ({}));
    const client = await getClient();
    const routerSession = findSessionByAgentId(agentId);

    if (routerSession) {
      const oldBackingId = routerSession.state.activeBackingAgentId;
      const [rawHistoryText, workspaceSummary] = await Promise.all([
        oldBackingId ? readForkHistoryText(client, oldBackingId) : Promise.resolve(undefined),
        gitStatusFn(routerSession.cwd),
      ]);
      const activeChildren = [];
      for (const childId of routerSession.state.childAgentIds.slice(-15)) {
        signal.throwIfAborted();
        try {
          const snap = await bounded(() => client.fetchAgent(childId), 5_000);
          if (snap?.agent) {
            activeChildren.push({
              id: snap.agent.id,
              title: snap.agent.title,
              role: snap.agent.labels?.[ROUTER_ROLE_LABEL],
              provider: snap.agent.provider,
              model: snap.agent.model,
              status: snap.agent.status,
            });
          }
        } catch {
          activeChildren.push({ id: childId, status: 'unknown' });
        }
      }

      const switching = Boolean(targetProvider && targetModel);
      const compacted = await compactFn({
        routes,
        failedCandidate: null,
        failureReason: switching
          ? `Manual switch to ${targetProvider}/${targetModel}`
          : 'Manual /compact request',
        turnLedger: routerSession.state.turnLedger,
        rawHistoryText,
        workspaceSummary,
        activeChildren,
        pendingPrompt: '',
        env,
        signal,
        onProgress,
      });

      commit();
      if (oldBackingId) {
        await archiveBackingSilently(client, oldBackingId);
        backingToSession.delete(oldBackingId);
      }

      routerSession.state.activeBackingAgentId = null;
      if (switching) {
        if (targetProvider === ROUTER_PROVIDER_ID) {
          routerSession.state.pinnedCandidate = null;
          routerSession.state.activeCandidate = null;
        } else {
          routerSession.state.pinnedCandidate = {
            provider: targetProvider,
            model: targetModel,
            ...(thinkingOptionId ? { thinking: thinkingOptionId } : {}),
          };
          routerSession.state.activeCandidate = routerSession.state.pinnedCandidate;
        }
      } else {
        routerSession.state.activeCandidate = routerSession.state.pinnedCandidate ?? routerSession.state.activeCandidate;
      }
      routerSession.state.pendingHandover = {
        text: compacted.text,
        compactedBy: compacted.compactedBy,
      };
      routerSession.state.turnLedger = [
        { userPrompt: '[Compacted session handover]', assistantReply: compacted.text },
      ];
      routerSession.emitPersistence();
      await routerSession.publishMetrics?.(routes);

      const destLabel = routerSession.state.pinnedCandidate
        ? `${routerSession.state.pinnedCandidate.provider}/${routerSession.state.pinnedCandidate.model}`
        : 'router/orchestrator chain';
      routerSession.emit?.({
        type: 'timeline.item',
        sessionId: routerSession.id,
        item: {
          id: `router-compact-note:${randomUUID()}`,
          type: 'notification',
          level: 'info',
          message: `Compacted via ${compacted.compactedBy} → ready on ${destLabel} (in-place handover on next message).`,
        },
      });

      return {
        mode: 'in-place',
        agentId,
        compactedBy: compacted.compactedBy,
        summary: compacted.text,
        provider: routerSession.state.pinnedCandidate?.provider ?? ROUTER_PROVIDER_ID,
        model: routerSession.state.pinnedCandidate?.model ?? 'orchestrator',
      };
    }

    // Direct concrete agent: compact with free Alan, create replacement with compacted handover, archive old.
    const snap = await bounded(() => client.fetchAgent(agentId), 10_000);
    const agent = snap?.agent;
    if (!agent?.id || !agent.workspaceId || !agent.cwd) {
      throw new Error(`Agent ${agentId} not found or has no workspace.`);
    }

    const [rawHistoryText, workspaceSummary] = await Promise.all([
      readForkHistoryText(client, agentId),
      gitStatusFn(agent.cwd),
    ]);

    const nextProvider = targetProvider ?? agent.provider;
    const nextModel = targetModel ?? (nextProvider === ROUTER_PROVIDER_ID ? 'orchestrator' : agent.model);
    const switchingProvider = nextProvider !== agent.provider;
    const switchingModel = switchingProvider || nextModel !== agent.model;

    const compacted = await compactFn({
      routes,
      failedCandidate: null,
      failureReason: switchingModel
        ? `Manual switch from ${agent.provider}/${agent.model ?? 'default'} to ${nextProvider}/${nextModel ?? 'default'}`
        : 'Manual /compact request',
      rawHistoryText,
      workspaceSummary,
      pendingPrompt: '',
      env,
      signal,
      onProgress,
    });

    let resolvedMode = targetModeId;
    if (!resolvedMode) {
      if (nextProvider === ROUTER_PROVIDER_ID) {
        resolvedMode = normalizeRouterMode(agent.currentModeId);
      } else if (!switchingProvider) {
        resolvedMode = agent.currentModeId;
      } else if (typeof client.listProviderModes === 'function' && agent.currentModeId) {
        try {
          const modeCatalog = await bounded(() => client.listProviderModes(nextProvider, { cwd: agent.cwd }), 5_000);
          if (modeCatalog?.modes?.some((m) => m.id === agent.currentModeId)) {
            resolvedMode = agent.currentModeId;
          }
        } catch {
          // Use target provider's default mode.
        }
      }
    }

    const attachment = {
      type: 'text',
      mimeType: 'text/plain',
      contextKind: 'chat_history',
      title: `Compacted session handover (${compacted.compactedBy})`,
      text: compacted.text,
    };

    commit();
    const created = await bounded(() => client.createAgent({
      workspaceId: agent.workspaceId,
      cwd: agent.cwd,
      title: agent.title ?? undefined,
      provider: nextProvider,
      ...(nextModel ? { model: nextModel } : {}),
      ...(resolvedMode ? { modeId: resolvedMode } : {}),
      ...(!switchingModel && agent.thinkingOptionId ? { thinkingOptionId: agent.thinkingOptionId } : {}),
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
      ...(!switchingProvider && agent.options ? { providerOptions: agent.options } : {}),
      attachments: [attachment],
      labels: {
        ...(agent.labels ?? {}),
        'paseo.compacted-from-agent-id': agentId,
        'paseo.compacted-by': compacted.compactedBy,
      },
    }), DEFAULT_TIMEOUT_MS);

    if (!created?.id) {
      throw new Error('Failed to create replacement agent after compaction.');
    }

    if (archiveOld) {
      if (typeof client.cancelAgent === 'function') await client.cancelAgent(agentId).catch(() => {});
      if (typeof client.archiveAgent === 'function') await client.archiveAgent(agentId).catch(() => {});
    }

    return {
      mode: 'replaced',
      agentId: created.id,
      previousAgentId: agentId,
      compactedBy: compacted.compactedBy,
      summary: compacted.text,
      provider: nextProvider,
      model: nextModel ?? null,
    };
  }

  function createRegistration() {
    return {
      id: ROUTER_PROVIDER_ID,
      label: 'Router',
      description: 'Single orchestrator entry point with automatic failover and free Alan session compaction.',
      async status() {
        try {
          const routes = await loadRoutes(routesPath);
          const candidates = routeCandidates(routes, 'orchestrator');
          const alanIds = await discoverAlanFn({ env }).catch(() => []);
          const bestAlan = rankAlanCompactorModels(
            alanIds,
            routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES,
          )[0];
          const diag = [
            `Orchestrator chain: ${candidates.map((c) => `${c.provider}/${c.model}`).join(' -> ')}`,
            `Router compactor (Alan): ${bestAlan ? `alan/${bestAlan}` : 'deterministic fallback'}`,
          ].join('\n');
          return { available: true, diagnostic: diag };
        } catch (error) {
          return { available: false, diagnostic: `Router configuration invalid: ${error?.message || String(error)}` };
        }
      },
      async connect() {
        const listeners = new Set();
        const emit = (event) => {
          for (const listener of listeners) listener(event);
        };

        async function resolvePreviewCandidate(session, routes) {
          if (session.exhausted) return null;
          const overrideThinking = session.state.thinkingOptionId;
          if (session.state.pinnedCandidate) {
            return {
              ...session.state.pinnedCandidate,
              ...(overrideThinking ? { thinking: overrideThinking } : {}),
            };
          }
          let candidates = [];
          try {
            candidates = routeCandidates(routes, 'orchestrator');
          } catch {
            return null;
          }
          for (const cand of candidates) {
            const check = healthStore ? await healthStore.isCandidateBlocked(routes, cand) : { blocked: false };
            if (!check.blocked) {
              return { ...cand, ...(overrideThinking ? { thinking: overrideThinking } : {}) };
            }
          }
          return candidates[0] ? { ...candidates[0], ...(overrideThinking ? { thinking: overrideThinking } : {}) } : null;
        }

        async function publishMetrics(session, routes) {
          const active = session.state.activeBackingAgentId && session.state.activeCandidate
            ? {
                ...session.state.activeCandidate,
                ...(session.state.thinkingOptionId ? { thinking: session.state.thinkingOptionId } : {}),
              }
            : null;
          const preview = active ?? await resolvePreviewCandidate(session, routes);
          const alanIds = await discoverAlanFn({ env }).catch(() => []);
          const bestAlan = rankAlanCompactorModels(
            alanIds,
            routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES,
          )[0];
          const metrics = [
            {
              label: 'Orchestrator',
              value: preview
                ? `${preview.provider}/${preview.model} (${preview.thinking ?? 'default'})`
                : 'standby',
              tone: active ? 'ok' : 'default',
            },
            {
              label: 'Permissions',
              value: session.state.mode === 'plan' ? 'ask' : (session.state.permissions ?? 'full-access'),
              tone: session.state.mode !== 'plan' && session.state.permissions !== 'ask' ? 'ok' : 'default',
            },
            {
              label: 'Router Alan',
              value: bestAlan ? `alan/${bestAlan}` : 'fallback',
              tone: bestAlan ? 'default' : 'warning',
            },
          ];
          emit({ type: 'session.metrics', sessionId: session.id, metrics });
          if (!active) publishUsage(session, {});
        }

        function publishUsage(session, usage, onlyWhenContextChanges = false) {
          if (!usage) return;
          const { contextWindowUsedTokens, contextWindowMaxTokens } = usage;
          const previous = session.state.contextUsage;
          const contextChanged = Number.isFinite(contextWindowUsedTokens)
            && (previous?.contextWindowUsedTokens !== contextWindowUsedTokens
              || previous?.contextWindowMaxTokens !== contextWindowMaxTokens);
          if (contextChanged) {
            session.state.contextUsage = { contextWindowUsedTokens, contextWindowMaxTokens };
            session.emitPersistence();
          }
          if (contextChanged || !onlyWhenContextChanges) emit({ type: 'session.usage', sessionId: session.id, usage });
        }

        function emitConfig(session) {
          emit({
            type: 'session.config',
            sessionId: session.id,
            config: {
              model: 'orchestrator',
              mode: session.state.mode,
              models: ROUTER_MODELS,
              modes: ROUTER_MODES,
              thinkingOptions: ROUTER_THINKING_OPTIONS,
              ...(session.state.thinkingOptionId ? { thinkingOptionId: session.state.thinkingOptionId } : {}),
            },
          });
        }

        async function resolveBackingAccess(session) {
          if (session.state.mode === 'plan') return 'plan';
          return session.state.permissions === 'ask' ? 'build' : 'full-access';
        }

        async function collectActiveChildren(client, session) {
          const results = [];
          for (const childId of session.state.childAgentIds.slice(-15)) {
            try {
              const res = await bounded(() => client.fetchAgent(childId), 5_000);
              const a = res?.agent;
              if (a) {
                results.push({
                  id: a.id,
                  title: a.title,
                  role: a.labels?.[ROUTER_ROLE_LABEL],
                  provider: a.provider,
                  model: a.model,
                  status: a.status,
                });
              }
            } catch {
              results.push({ id: childId, status: 'unknown' });
            }
          }
          return results;
        }

        async function createBackingOrchestrator({
          client,
          session,
          routes,
          candidate,
          access,
          catalogs,
          catalogMs,
          skipNotes,
        }) {
          const { provider, model } = candidate;
          const requestedThinking = session.state.thinkingOptionId ?? candidate.thinking;
          if (!catalogs.has(provider)) {
            try {
              const catalog = await bounded(
                () => client.listProviderModels(provider, { cwd: session.cwd }),
                catalogMs,
              );
              if (catalog?.provider !== provider) throw new Error('unexpected catalog provider');
              if ([`Unknown provider: ${provider}`, `Provider ${provider} is disabled`,
                `Provider ${provider} is not available`].includes(catalog.error)) {
                catalogs.set(provider, []);
                skipNotes.push(`${provider}: ${catalog.error}`);
                return null;
              }
              if (catalog.error !== null || !Array.isArray(catalog.models)) {
                throw new Error(catalog.error || 'invalid catalog response');
              }
              catalogs.set(provider, catalog.models.filter((entry) => entry.isSelectable !== false));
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
              return null;
            }
          }

          let thinking = requestedThinking;
          let selected = matchCatalogModel(provider, catalogs.get(provider), model, thinking);
          if (!selected && session.state.thinkingOptionId && candidate.thinking !== session.state.thinkingOptionId) {
            thinking = candidate.thinking;
            selected = matchCatalogModel(provider, catalogs.get(provider), model, thinking);
          }
          if (!selected) {
            skipNotes.push(`${provider}/${model}: not in catalog or thinking unsupported`);
            return null;
          }

          const mode = childMode(null, provider, access);
          if (provider === 'antigravity' || provider === 'vibe') {
            const modeErr = await unavailableMode(client, provider, session.cwd, mode, access, catalogMs);
            if (modeErr) {
              skipNotes.push(modeErr);
              catalogs.set(provider, []);
              return null;
            }
          }

          const providerOptions = childOptions(provider, access);
          const useOrchestratorPrompt = session.state.mode === 'orchestrator';
          const { text: rolePromptText } = useOrchestratorPrompt
            ? await loadRolePrompt(routes, 'orchestrator', routesPath)
            : { text: undefined };
          let child;
          try {
            child = await bounded(() => client.createAgent({
              ...(session.frontAgentId ? { callerAgentId: session.frontAgentId } : {}),
              ...(session.workspaceId ? { workspaceId: session.workspaceId } : {}),
              cwd: session.cwd,
              title: session.state.mode,
              provider,
              model: selected.id,
              ...(thinking === undefined ? {} : { thinkingOptionId: thinking }),
              modeId: mode,
              ...(providerOptions ? { providerOptions } : {}),
              ...(!PROVIDERS_WITHOUT_SYSTEM_PROMPT.has(provider) && rolePromptText
                ? { systemPrompt: rolePromptText }
                : {}),
              background: true,
              labels: {
                [ROUTER_ROLE_LABEL]: 'orchestrator',
                ...(session.frontAgentId ? { [ROUTER_FRONT_LABEL]: session.frontAgentId } : {}),
              },
            }), DEFAULT_TIMEOUT_MS);
          } catch (err) {
            const msg = err?.message || 'createAgent failed';
            const classified = classifyFailure({ message: msg });
            skipNotes.push(`${provider}/${selected.id}: create failed (${msg})`);
            if (healthStore) await healthStore.recordFailure(routes, { provider, model: selected.id }, classified);
            if (classified.scope === 'provider') catalogs.set(provider, []);
            return null;
          }

          const permissionMismatch = access === 'full-access'
            ? (!isFullAccess(child) || (provider === 'vibe' && child.options?.auto_accept !== true))
            : isUnattended(child);
          if (!child?.id || child.provider !== provider || child.model !== selected.id
            || child.currentModeId !== mode || child.providerUnavailable || permissionMismatch) {
            skipNotes.push(`${provider}/${selected.id}: created agent failed permission/mode verification`);
            await archiveBackingSilently(client, child?.id);
            return null;
          }

          const effectiveThinking = child.effectiveThinkingOptionId ?? thinking;
          return {
            agentId: child.id,
            candidate: { provider, model: selected.id, ...(effectiveThinking ? { thinking: effectiveThinking } : {}) },
          };
        }

        async function summarizeAndApplySessionTitle(session, userText) {
          try {
            const client = await getClient();
            if (typeof client.updateAgent !== 'function') return;
            const routes = await loadRoutes(routesPath).catch(() => ({}));
            const title = await summarizeTitle(userText, {
              env,
              ...(fetchImpl ? { fetchImpl } : {}),
              preferences: routes?.router?.compactorCandidates,
            });
            if (!title) return;
            if (typeof client.fetchAgent === 'function') {
              const snap = await bounded(() => client.fetchAgent(session.frontAgentId), 5_000).catch(() => null);
              const currentTitle = snap?.agent?.title?.trim();
              if (currentTitle && !isDefaultOrAutoTitle(currentTitle, userText)) {
                return;
              }
            }
            await bounded(() => client.updateAgent(session.frontAgentId, { name: title }), 5_000);
          } catch {
            // Title summarization is strictly best-effort and must never disturb the active turn.
          }
        }

        async function runBackingTurn({ client, session, backingAgentId, promptText, stallTimeoutMs }) {
          const toolCalls = new Map();
          const assistantSnapshots = new Map();
          let currentMessageId = randomUUID();
          const settled = Promise.withResolvers();
          if (session.canceledByUser) return { status: 'canceled' };
          let lastAssistantText = '';
          let done = false;
          let stallTimer = null;
          let unsubEvents = () => {};
          let unsubTimeline = null;
          let usageSubscription;
          let requestedPermission = false;
          let sendStarted = false;
          let deliveryConfirmed = false;
          let sendError;
          let reconciling = false;
          let askQuestionHandoff = null;
          const seenAskQuestionIds = new Set();
          const matchesDispatch = (item) => (item.type === 'user_message' && item.clientMessageId === currentMessageId)
            || (item.type === 'tool_call' && item.callId === `paseo-agent-message:${currentMessageId}`);
          const hasPendingPermission = () => [...session.pendingPermissions.values()].some(({ agentId }) => agentId === backingAgentId);
          const hasPendingSyntheticAskQuestion = () => [...session.pendingPermissions.values()]
            .some((req) => req.agentId === backingAgentId && req.syntheticAskQuestion);
          const releasePermissions = () => {
            unsubEvents();
            if (typeof unsubTimeline === 'function') unsubTimeline();
            else unsubTimeline?.unsubscribe?.();
            session.permissionSubscriptions.delete(releasePermissions);
          };
          session.permissionSubscriptions.add(releasePermissions);

          return await new Promise((resolve) => {
            const clearSyntheticAskQuestions = () => {
              for (const [id, req] of [...session.pendingPermissions]) {
                if (req.agentId === backingAgentId && req.syntheticAskQuestion) {
                  req.acknowledge();
                  session.pendingPermissions.delete(id);
                  emit({ type: 'session.permission_resolved', sessionId: session.id, permissionId: id });
                }
              }
            };

            const finish = (outcome) => {
              if (done) return;
              done = true;
              askQuestionHandoff?.cancelSettled.resolve();
              settled.resolve();
              if (stallTimer) clearTimeout(stallTimer);
              stallTimer = null;
              clearSyntheticAskQuestions();
              if (!hasPendingPermission()) releasePermissions();
              if (usageSubscription) void usageSubscription.release().catch(() => {});
              session.activeBackingInterrupt = null;
              resolve({
                ...outcome,
                requestedPermission,
                assistantReply: lastAssistantText,
                toolCalls: [...toolCalls.values()],
              });
            };

            const bumpStall = () => {
              clearTimeout(stallTimer);
              stallTimer = null;
              if (!done && sendStarted && !askQuestionHandoff && !hasPendingSyntheticAskQuestion()) {
                stallTimer = setTimeout(() => void reconcile(), stallTimeoutMs);
              }
            };

            const reconcile = async () => {
              if (done || reconciling) return;
              reconciling = true;
              const scheduledTimer = stallTimer;
              let agent;
              let inspectionError;
              let recoveredItems = [];
              try {
                const snapshot = await bounded(() => client.fetchAgent(backingAgentId), 5_000);
                if (snapshot?.error) throw new Error(snapshot.error);
                agent = snapshot?.agent;
                if (['idle', 'error'].includes(agent?.status) && !agent.activeTurn
                  && typeof client.fetchAgentTimeline === 'function') {
                  const tail = await bounded(() => client.fetchAgentTimeline(backingAgentId, { limit: 100, wholeTurns: true }), 5_000);
                  if (tail?.error) throw new Error(tail.error);
                  agent = tail?.agent ?? agent;
                  const entries = tail?.entries ?? [];
                  const submittedIndex = entries.findIndex(({ item }) => matchesDispatch(item));
                  if (submittedIndex >= 0 && !done && scheduledTimer === stallTimer) {
                    // Provenance sends acknowledge queue admission, not prompt dispatch.
                    const submitted = entries[submittedIndex];
                    deliveryConfirmed ||= Boolean(submitted.turnId) || submitted.item.type === 'tool_call'
                      || agent.status === 'error';
                    if (submitted.turnId) recoveredItems = entries.filter(({ turnId }) => turnId === submitted.turnId);
                    else {
                      // The pinned daemon exposes projected rows without turn IDs.
                      for (const entry of entries.slice(submittedIndex + 1)) {
                        if (entry.item.type === 'user_message' || entry.item.agentMessage) break;
                        recoveredItems.push(entry);
                      }
                    }
                  }
                }
              } catch (error) {
                inspectionError = error.message;
              } finally {
                reconciling = false;
              }
              if (done) return;
              if (scheduledTimer !== stallTimer) {
                bumpStall();
                return;
              }

              if (Array.isArray(agent?.pendingPermissions)) {
                const pending = new Set(agent.pendingPermissions.map(({ id }) => id));
                for (const [id, request] of session.pendingPermissions) {
                  if (request.agentId === backingAgentId && !request.syntheticAskQuestion && !pending.has(id)) resolvePermission(id);
                }
                for (const request of agent.pendingPermissions) requestPermission(request);
              }
              if (hasPendingPermission() || agent?.status === 'running' || agent?.activeTurn) {
                bumpStall();
                return;
              }
              if (deliveryConfirmed) {
                if (agent?.status === 'error' || agent?.lastError) {
                  // Missed events may include side effects, so this failure must bypass failover.
                  finish({ status: 'failed', stopRouting: true, error: { message: agent.lastError ?? 'Backing turn failed' } });
                  return;
                }
                if (agent?.status === 'idle' && !agent.archivedAt && !agent.providerUnavailable) {
                  for (const { item } of recoveredItems) {
                    if (item.type !== 'assistant_message') continue;
                    const id = item.messageId && `${backingAgentId}:${item.messageId}`;
                    const streamed = assistantSnapshots.get(id) ?? '';
                    if (item.text.startsWith(streamed) && item.text !== streamed) {
                      handleStreamEvent({ type: 'timeline', item: { ...item, text: item.text.slice(streamed.length) } });
                    }
                  }
                  publishUsage(session, agent.lastUsage);
                  finish({ status: 'completed' });
                  return;
                }
              }

              const quiet = `No backing events for ${stallTimeoutMs}ms${deliveryConfirmed ? '' : ' and prompt dispatch is unconfirmed'}`;
              const state = inspectionError ? `daemon inspection failed (${inspectionError})`
                : agent ? `daemon reports ${agent.status}` : 'backing agent is missing';
              finish({
                status: 'failed',
                uncertain: true,
                error: { message: `${sendError ?? quiet}; ${state}` },
              });
            };

            const resolvePermission = (requestId) => {
              if (session.pendingPermissions.get(requestId)?.agentId !== backingAgentId) return;
              session.pendingPermissions.get(requestId).acknowledge();
              session.pendingPermissions.delete(requestId);
              emit({ type: 'session.permission_resolved', sessionId: session.id, permissionId: requestId });
              if (done && !hasPendingPermission()) releasePermissions();
              else bumpStall();
            };

            const requestPermission = (request) => {
              if (done || !request?.id || session.pendingPermissions.has(request.id)) return;
              requestedPermission = true;
              const { promise: acknowledged, resolve: acknowledge } = Promise.withResolvers();
              const questions = request.kind === 'question' ? normalizeAskQuestions(request.input?.questions) : [];
              session.pendingPermissions.set(request.id, {
                ...(questions.length ? { questions } : {}),
                agentId: backingAgentId, resolve: resolvePermission, acknowledged, acknowledge,
              });
              bumpStall();
              emit({
                type: 'session.permission',
                sessionId: session.id,
                request: {
                  ...request,
                  name: request.name ?? 'permission',
                  kind: ['tool', 'plan', 'question', 'mode', 'other'].includes(request.kind) ? request.kind : 'other',
                },
              });
            };

            const bridgeAskQuestionToolCall = (raw) => {
              if (raw.name !== 'ask_question') return;
              const rawCallId = raw.callId ?? raw.id;
              const permissionId = `ask-question:${rawCallId ?? randomUUID()}`;
              if (TERMINAL_TOOL_STATUSES.has(raw.status)) {
                if (rawCallId && session.pendingPermissions.get(permissionId)?.syntheticAskQuestion) {
                  resolvePermission(permissionId);
                }
                return;
              }
              if (rawCallId && (seenAskQuestionIds.has(permissionId) || session.pendingPermissions.has(permissionId))) return;
              const questions = normalizeAskQuestions(raw.detail?.input?.questions);
              if (!questions.length) return;
              if (rawCallId) seenAskQuestionIds.add(permissionId);
              requestedPermission = true;
              const { promise: acknowledged, resolve: acknowledge } = Promise.withResolvers();
              session.pendingPermissions.set(permissionId, {
                agentId: backingAgentId,
                resolve: resolvePermission,
                acknowledged,
                acknowledge,
                syntheticAskQuestion: true,
                questions,
                onResponse: async (response) => {
                  const formattedReply = formatAskQuestionReply(questions, response);
                  const handoff = { cancelSettled: Promise.withResolvers() };
                  askQuestionHandoff = handoff;
                  clearTimeout(stallTimer);
                  stallTimer = null;
                  resolvePermission(permissionId);
                  emitQuestionTrace(session, permissionId, questions, response);
                  if (typeof client.cancelAgent === 'function') {
                    await bounded(() => client.cancelAgent(backingAgentId), 3_000).catch(() => {});
                    const cancelWait = new AbortController();
                    await Promise.race([
                      handoff.cancelSettled.promise,
                      delay(2_000, undefined, { signal: cancelWait.signal }).catch(() => {}),
                    ]);
                    cancelWait.abort();
                  }
                  if (done || session.canceledByUser) {
                    if (askQuestionHandoff === handoff) askQuestionHandoff = null;
                    return;
                  }
                  const nextMessageId = randomUUID();
                  currentMessageId = nextMessageId;
                  deliveryConfirmed = false;
                  if (askQuestionHandoff === handoff) askQuestionHandoff = null;
                  bumpStall();
                  try {
                    const receipt = await bounded(
                      () => Promise.race([
                        client.sendAgentMessage(backingAgentId, formattedReply, {
                          sourceAgentId: session.frontAgentId ?? backingAgentId,
                          messageId: nextMessageId,
                        }),
                        settled.promise,
                      ]),
                      DEFAULT_TIMEOUT_MS,
                    );
                    if (!done) deliveryConfirmed ||= receipt?.deliveryStatus !== 'queued';
                  } catch (error) {
                    sendError = `Prompt delivery was not acknowledged (${error.message})`;
                    void reconcile();
                    throw error;
                  }
                },
              });
              bumpStall();
              emit({
                type: 'session.permission',
                sessionId: session.id,
                request: {
                  id: permissionId,
                  name: 'ask_question',
                  kind: 'question',
                  title: 'Question',
                  input: { questions },
                },
              });
            };

            const handleStreamEvent = (ev) => {
              if (!ev || typeof ev !== 'object') return;
              if (ev.type === 'permission_requested') return requestPermission(ev.request);
              if (ev.type === 'permission_resolved') return resolvePermission(ev.requestId);
              if (done || !sendStarted) return;
              bumpStall();
              if (ev.type === 'timeline' && ev.item) {
                const raw = ev.item;
                if (matchesDispatch(raw) && ev.turnId) deliveryConfirmed = true;
                if (raw.type === 'tool_call') {
                  const key = raw.callId ?? raw.id ?? randomUUID();
                  toolCalls.set(key, {
                    name: raw.name ?? 'tool',
                    status: raw.status ?? 'running',
                    summary: summarizeToolCall(raw),
                  });
                  bridgeAskQuestionToolCall(raw);
                }
                const mapped = mapStreamItemToProviderItem(backingAgentId, raw);
                if (mapped?.type === 'assistant_message' && mapped.text) {
                  const id = mapped.messageId ?? mapped.id;
                  const chunk = { ...mapped, id };
                  const text = (assistantSnapshots.get(id) ?? '') + chunk.text;
                  assistantSnapshots.set(id, text);
                  lastAssistantText = text;
                  session.emitConversation(chunk, { ...chunk, text });
                } else if (mapped) {
                  emit({ type: 'timeline.item', sessionId: session.id, item: mapped });
                }
                return;
              }
              if (ev.type === 'turn_completed') {
                publishUsage(session, ev.usage);
                finish({ status: 'completed' });
                return;
              }
              if (ev.type === 'turn_canceled') {
                if (askQuestionHandoff && !session.canceledByUser) {
                  askQuestionHandoff.cancelSettled.resolve();
                  return;
                }
                finish({ status: 'canceled' });
                return;
              }
              if (ev.type === 'turn_failed') {
                finish({
                  status: 'failed',
                  terminalFailure: true,
                  error: {
                    message: ev.error ?? 'Backing turn failed',
                    code: ev.code,
                    diagnostic: ev.diagnostic,
                  },
                });
              }
            };

            const hasTimelineSub = typeof client.subscribeAgentTimeline === 'function';
            if (typeof client.subscribe === 'function') {
              unsubEvents = client.subscribe((event) => {
                if (!event) return;
                if (!hasTimelineSub && event.type === 'agent_stream' && event.agentId === backingAgentId) {
                  handleStreamEvent(event.event ?? event.payload?.event);
                } else if (event.type === 'agent_permission_request' && event.agentId === backingAgentId) {
                  requestPermission(event.request);
                } else if (event.type === 'agent_permission_resolved' && event.agentId === backingAgentId) {
                  resolvePermission(event.requestId);
                } else if (event.type === 'agent_deleted' && event.agentId === backingAgentId) {
                  finish({ status: 'failed', error: { message: 'Backing agent was deleted unexpectedly' } });
                }
              });
            }

            session.activeBackingInterrupt = async () => {
              session.canceledByUser = true;
              if (typeof client.cancelAgent === 'function') {
                await bounded(() => client.cancelAgent(backingAgentId), 5_000).catch(() => {});
              }
              finish({ status: 'canceled' });
            };

            Promise.resolve()
              .then(async () => {
                if (session.frontAgentId && typeof client.observeAgents === 'function') {
                  const reportUsage = (agent) => {
                    if (!done && agent?.id === backingAgentId && session.state.activeBackingAgentId === backingAgentId) {
                      publishUsage(session, agent.lastUsage, true);
                    }
                  };
                  usageSubscription = client.observeAgents({
                    includeBackground: true,
                    filter: { labels: { [ROUTER_FRONT_LABEL]: session.frontAgentId, [ROUTER_ROLE_LABEL]: 'orchestrator' } },
                  });
                  usageSubscription.subscribe({
                    snapshot: (snapshot) => reportUsage(snapshot.entries.find(({ agent }) => agent.id === backingAgentId)?.agent),
                    update: (message) => {
                      if (message.type === 'agent_update' && message.payload.kind === 'upsert') reportUsage(message.payload.agent);
                    },
                  });
                  void usageSubscription.ready.catch(() => {});
                }
                if (hasTimelineSub) {
                  unsubTimeline = client.subscribeAgentTimeline(backingAgentId, (msg) => {
                    if (msg?.type === 'agent_stream') {
                      const ev = msg.payload?.event ?? msg.event;
                      const evAgentId = msg.payload?.agentId ?? msg.agentId;
                      if (!evAgentId || evAgentId === backingAgentId) {
                        handleStreamEvent(ev);
                      }
                    }
                  });
                  if (unsubTimeline?.ready) await bounded(() => unsubTimeline.ready, 5_000);
                }
                if (done || session.canceledByUser) return;
                sendStarted = true;
                bumpStall();
                const receipt = await bounded(
                  () => Promise.race([
                    client.sendAgentMessage(backingAgentId, promptText, {
                      sourceAgentId: session.frontAgentId ?? backingAgentId,
                      messageId: currentMessageId,
                    }),
                    settled.promise,
                  ]),
                  DEFAULT_TIMEOUT_MS,
                );
                if (!done) deliveryConfirmed ||= receipt?.deliveryStatus !== 'queued';
              })
              .catch((error) => {
                if (!sendStarted) {
                  finish({
                    status: 'failed',
                    stopRouting: true,
                    error: { message: `Could not subscribe to backing agent ${backingAgentId}: ${error.message}. Prompt was not sent.` },
                  });
                  return;
                }
                sendError = `Prompt delivery was not acknowledged (${error.message})`;
                void reconcile();
              });
          });
        }

        async function executePromptTurn(session, turnId, userText, emit) {
          session.canceledByUser = false;
          session.turnAbort = new AbortController();
          session.exhausted = false;
          // A cold turn spawns a harness before anything streams; say so, or the
          // pane sits empty from Enter until the first child event.
          if (!session.state.activeBackingAgentId || !session.state.activeCandidate) {
            emit({
              type: 'timeline.item',
              sessionId: session.id,
              item: {
                id: `router-start:${turnId}`,
                type: 'notification',
                level: 'info',
                message: 'Starting orchestrator session (selecting route and spawning harness)...',
              },
            });
          }
          let routes;
          try {
            routes = await loadRoutes(routesPath);
          } catch (err) {
            emit({
              type: 'session.turn',
              sessionId: session.id,
              turnId,
              state: 'failed',
              error: { message: `Could not read routes.json: ${err?.message || String(err)}` },
            });
            return;
          }

          let client;
          try {
            client = await getClient();
          } catch (err) {
            emit({
              type: 'session.turn',
              sessionId: session.id,
              turnId,
              state: 'failed',
              error: { message: `Router could not connect to local Paseo daemon: ${err?.message || String(err)}` },
            });
            return;
          }

          const access = await resolveBackingAccess(session);
          const candidates = routeCandidates(routes, 'orchestrator');
          const catalogMs = routes?.router?.recovery?.catalogTimeoutMs ?? DEFAULT_CATALOG_TIMEOUT_MS;
          const stallTimeoutMs = routes?.router?.recovery?.stallTimeoutMs ?? 300_000;
          const { path: rolePromptPath, text: rolePromptText } = await loadRolePrompt(routes, 'orchestrator', routesPath);
          const policyText = await policyLoader(env);

          const catalogs = new Map();
          const triedKeys = new Set();
          const skipNotes = [];
          let lastFailure = null;
          let interruptedTurn = null;
          let forceRecoveryHandover = false;

          const classifyBackingFailure = (error) => {
            const failure = classifyFailure(error);
            if (!['transient', 'rate_limit'].includes(failure.kind)) return failure;
            const reason = summarizeRetryError(error);
            return {
              ...failure,
              reason: failure.retryAfterMs ? `${reason}; retry after ${failure.retryAfterMs}ms` : reason,
            };
          };
          const maxRetries = transientRetryCount(routes);
          const runCandidate = async (candidate, backingAgentId, promptText) => {
            for (let attempt = 0; ; attempt += 1) {
              const result = await runBackingTurn({ client, session, backingAgentId, promptText, stallTimeoutMs });
              if (session.canceledByUser) return { status: 'canceled' };
              if (result.uncertain) {
                throw new Error(`Backing agent ${backingAgentId}: ${result.error.message}. The turn may have run. Inspect its activity before retrying.`);
              }
              if (result.stopRouting) throw new Error(result.error.message);
              if (!result.terminalFailure || result.requestedPermission || result.toolCalls.length
                || result.assistantReply || attempt >= maxRetries) return result;
              const failure = classifyFailure(result.error);
              if (!['transient', 'rate_limit'].includes(failure.kind)) return result;

              const retry = attempt + 1;
              emit({
                type: 'timeline.item',
                sessionId: session.id,
                item: {
                  id: `router-retry:${turnId}:${candidate.provider}/${candidate.model}:${retry}`,
                  type: 'notification',
                  level: 'warning',
                  message: `Retrying ${candidate.model} ${retry}/${maxRetries} (${summarizeRetryError(result.error)})`,
                },
              });
              try {
                await delay(failure.retryAfterMs ?? Math.min(250 * 2 ** attempt, 4_000), undefined, {
                  signal: session.turnAbort.signal,
                });
              } catch (error) {
                if (session.turnAbort.signal.aborted) return { status: 'canceled' };
                throw error;
              }
            }
          };

          // 1. Try reusing the existing active backing orchestrator first if healthy.
          if (session.state.activeBackingAgentId && session.state.activeCandidate) {
            const activeCand = session.state.activeCandidate;
            const blocked = healthStore
              ? await healthStore.isCandidateBlocked(routes, activeCand)
              : { blocked: false };
            if (!blocked.blocked) {
              let backing;
              try {
                const snap = await bounded(() => client.fetchAgent(session.state.activeBackingAgentId), 8_000);
                backing = snap?.agent;
              } catch {
                // An unavailable snapshot is handled like a missing backing agent.
              }
              if (backing && !backing.archivedAt && !backing.providerUnavailable) {
                triedKeys.add(`${activeCand.provider}/${activeCand.model}`);
                publishUsage(session, backing.lastUsage);
                await publishMetrics(session, routes);
                const result = await runCandidate(activeCand, session.state.activeBackingAgentId, userText);
                if (result.status === 'completed') {
                  if (healthStore) await healthStore.recordSuccess(routes, activeCand);
                  session.state.turnLedger.push({ userPrompt: userText, assistantReply: result.assistantReply });
                  session.state.turnLedger = session.state.turnLedger.slice(-20);
                  session.emitPersistence();
                  emit({ type: 'session.turn', sessionId: session.id, turnId, state: 'completed' });
                  return;
                }
                if (result.status === 'canceled' || session.canceledByUser) {
                  emit({ type: 'session.turn', sessionId: session.id, turnId, state: 'canceled' });
                  return;
                }
                // Runtime failure on active backing orchestrator -> classify, cool down, and immediately recover!
                const classified = classifyBackingFailure(result.error);
                lastFailure = { candidate: activeCand, classified };
                interruptedTurn = { toolCalls: result.toolCalls, partialReply: result.assistantReply };
                forceRecoveryHandover = true;
                skipNotes.push(`${activeCand.provider}/${activeCand.model}: ${classified.kind} (${classified.reason})`);
                if (healthStore && classified.scope !== 'none') {
                  await healthStore.recordFailure(routes, activeCand, classified);
                }
                await archiveBackingSilently(client, session.state.activeBackingAgentId);
                session.state.activeBackingAgentId = null;
                session.state.activeCandidate = null;
                session.emitPersistence();
              } else {
                // Persisted backing agent disappeared (e.g. daemon restart) -> seamlessly spawn replacement with handover.
                if (session.state.turnLedger.length > 0) {
                  lastFailure = {
                    candidate: activeCand,
                    classified: { kind: 'transient', reason: 'Previous backing orchestrator session was unavailable after restart' },
                  };
                  forceRecoveryHandover = true;
                }
                session.state.activeBackingAgentId = null;
                session.state.activeCandidate = null;
              }
            } else {
              skipNotes.push(`active ${activeCand.provider}/${activeCand.model} cooled down (${blocked.scopeKey}: ${blocked.kind})`);
              lastFailure = {
                candidate: activeCand,
                classified: { kind: blocked.kind, reason: blocked.reason },
              };
              forceRecoveryHandover = session.state.turnLedger.length > 0;
              await archiveBackingSilently(client, session.state.activeBackingAgentId);
              session.state.activeBackingAgentId = null;
              session.state.activeCandidate = null;
            }
          }

          // 2. Walk candidates (pinned candidate first if set; then healthy chain; then earliest transient fallback).
          const effectiveCandidates = session.state.pinnedCandidate
            ? [
                session.state.pinnedCandidate,
                ...candidates.filter(
                  (c) => !(c.provider === session.state.pinnedCandidate.provider && c.model === session.state.pinnedCandidate.model),
                ),
              ]
            : candidates;
          const buildOrder = async () => {
            const healthy = [];
            const cooled = [];
            for (const cand of effectiveCandidates) {
              const key = `${cand.provider}/${cand.model}`;
              if (triedKeys.has(key)) continue;
              const check = healthStore ? await healthStore.isCandidateBlocked(routes, cand) : { blocked: false };
              if (check.blocked) {
                cooled.push({ cand, check });
              } else {
                healthy.push(cand);
              }
            }
            if (healthy.length > 0) {
              for (const { cand, check } of cooled) {
                skipNotes.push(`skipped ${cand.provider}/${cand.model} (${check.scopeKey}: ${check.kind})`);
              }
              return healthy;
            }
            // Probe the earliest transient cooldown only when the provider gave no retry delay.
            const recoverable = cooled
              .filter(({ check }) => ['transient', 'rate_limit'].includes(check.kind)
                && !parseRetryAfterMs(check.reason, Date.now()))
              .sort((a, b) => a.check.until - b.check.until);
            for (const { cand, check } of cooled) {
              skipNotes.push(`cooldown ${cand.provider}/${cand.model} (${check.scopeKey}: ${check.kind})`);
            }
            return recoverable.length ? [recoverable[0].cand] : [];
          };

          const queue = await buildOrder();
          for (const candidate of queue) {
            if (session.canceledByUser) {
              emit({ type: 'session.turn', sessionId: session.id, turnId, state: 'canceled' });
              return;
            }
            const key = `${candidate.provider}/${candidate.model}`;
            if (triedKeys.has(key)) continue;
            triedKeys.add(key);

            const created = await createBackingOrchestrator({
              client,
              session,
              routes,
              candidate,
              access,
              catalogs,
              catalogMs,
              skipNotes,
            });
            if (!created) continue;

            const needsHandover = forceRecoveryHandover
              || session.state.turnLedger.length > 0
              || Boolean(interruptedTurn?.toolCalls?.length || interruptedTurn?.partialReply);

            let effectiveUserPrompt = userText;
            const pendingHandover = session.state.pendingHandover;
            if (pendingHandover && !lastFailure) {
              effectiveUserPrompt = `${pendingHandover.text}\n\n### Pending User Request\n${userText}`;
              session.state.pendingHandover = null;
              session.emitPersistence();
            } else if (needsHandover && lastFailure) {
              emit({
                type: 'timeline.item',
                sessionId: session.id,
                item: {
                  id: `router-notice:${randomUUID()}`,
                  type: 'notification',
                  level: 'warning',
                  message: `Orchestrator ${lastFailure.candidate.provider}/${lastFailure.candidate.model} failed (${lastFailure.classified.kind}). Compacting session via free Alan model and failing over immediately to ${created.candidate.provider}/${created.candidate.model}...`,
                },
              });
              let compacted;
              try {
                compacted = await runCompaction(session.frontAgentId ?? session.id, 'auto', async ({ signal, onProgress }) => {
                  const [workspaceSummary, activeChildren] = await Promise.all([
                    gitStatusFn(session.cwd),
                    collectActiveChildren(client, session),
                  ]);
                  signal.throwIfAborted();
                  return compactFn({
                    routes,
                    failedCandidate: lastFailure.candidate,
                    failureReason: lastFailure.classified.reason,
                    turnLedger: session.state.turnLedger,
                    interruptedTurn,
                    workspaceSummary,
                    activeChildren,
                    pendingPrompt: userText,
                    env,
                    signal,
                    onProgress,
                  });
                });
              } catch (error) {
                await archiveBackingSilently(client, created.agentId);
                throw error;
              }
              effectiveUserPrompt = compacted.text;
              emit({
                type: 'timeline.item',
                sessionId: session.id,
                item: {
                  id: `router-handover:${randomUUID()}`,
                  type: 'notification',
                  level: 'info',
                  message: `Handover ready (compacted by ${compacted.compactedBy}) -> active orchestrator: ${created.candidate.provider}/${created.candidate.model}.`,
                },
              });
            } else if (lastFailure) {
              emit({
                type: 'timeline.item',
                sessionId: session.id,
                item: {
                  id: `router-failover:${randomUUID()}`,
                  type: 'notification',
                  level: 'warning',
                  message: `Orchestrator ${lastFailure.candidate.provider}/${lastFailure.candidate.model} failed (${lastFailure.classified.kind}); failing over immediately to ${created.candidate.provider}/${created.candidate.model}.`,
                },
              });
            }

            const useOrchestratorPrompt = session.state.mode === 'orchestrator';
            const dispatchPrompt = composeTaskPrompt({
              selector: useOrchestratorPrompt ? 'orchestrator' : session.state.mode,
              access,
              provider: created.candidate.provider,
              prompt: effectiveUserPrompt,
              rolePromptPath: useOrchestratorPrompt ? rolePromptPath : undefined,
              rolePromptText: useOrchestratorPrompt ? rolePromptText : undefined,
              policyText: PROVIDERS_WITHOUT_SYSTEM_PROMPT.has(created.candidate.provider) ? policyText : undefined,
            });

            registerBacking(session, created.agentId);
            session.state.activeCandidate = created.candidate;
            session.emitPersistence();
            publishUsage(session, {});
            await publishMetrics(session, routes);
            if (!lastFailure) {
              // Fresh spawn: failovers and handovers already announce their target.
              emit({
                type: 'timeline.item',
                sessionId: session.id,
                item: {
                  id: `router-ready:${turnId}`,
                  type: 'notification',
                  level: 'info',
                  message: `Orchestrator session ready on ${created.candidate.provider}/${created.candidate.model}.`,
                },
              });
            }

            const result = await runCandidate(created.candidate, created.agentId, dispatchPrompt);

            if (result.status === 'completed') {
              if (healthStore) await healthStore.recordSuccess(routes, created.candidate);
              session.state.turnLedger.push({ userPrompt: userText, assistantReply: result.assistantReply });
              session.state.turnLedger = session.state.turnLedger.slice(-20);
              session.emitPersistence();
              emit({ type: 'session.turn', sessionId: session.id, turnId, state: 'completed' });
              return;
            }
            if (result.status === 'canceled' || session.canceledByUser) {
              emit({ type: 'session.turn', sessionId: session.id, turnId, state: 'canceled' });
              return;
            }

            const classified = classifyBackingFailure(result.error);
            lastFailure = { candidate: created.candidate, classified };
            interruptedTurn = { toolCalls: result.toolCalls, partialReply: result.assistantReply };
            forceRecoveryHandover = session.state.turnLedger.length > 0
              || Boolean(result.toolCalls?.length || result.assistantReply);
            skipNotes.push(`${created.candidate.provider}/${created.candidate.model}: ${classified.kind} (${classified.reason})`);
            if (healthStore && classified.scope !== 'none') {
              await healthStore.recordFailure(routes, created.candidate, classified);
            }
            await archiveBackingSilently(client, created.agentId);
            session.state.activeBackingAgentId = null;
            session.state.activeCandidate = null;
            session.emitPersistence();
          }

          session.exhausted = true;
          await publishMetrics(session, routes);
          const summary = [
            'All orchestrator candidates failed or are in cooldown.',
            ...skipNotes.map((note) => `- ${note}`),
            'Run `paseo-router status` or `paseo-router reset` in `./pc shell` to inspect or clear cooldowns.',
          ].join('\n');
          emit({
            type: 'timeline.item',
            sessionId: session.id,
            item: {
              id: `router-exhausted:${randomUUID()}`,
              type: 'notification',
              level: 'error',
              message: summary,
            },
          });
          emit({
            type: 'session.turn',
            sessionId: session.id,
            turnId,
            state: 'failed',
            error: { message: 'All orchestrator candidates exhausted. See router notification for details.' },
          });
        }

        return {
          version: 1,
          capabilities: ROUTER_CAPABILITIES,
          onEvent(listener) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          async send(input) {
            if (input.type === 'catalog') {
              emit({
                type: 'catalog',
                requestId: input.requestId,
                catalog: {
                  models: ROUTER_MODELS,
                  modes: ROUTER_MODES,
                  defaultModel: 'orchestrator',
                  defaultMode: 'orchestrator',
                },
              });
              return;
            }

            if (input.type === 'session.open') {
              const hasPersistedPermissions = input.persistence?.data?.permissions === 'ask'
                || input.persistence?.data?.permissions === 'full-access';
              const state = normalizePersistence(input.persistence);
              if (isValidRouterMode(input.config.mode)) {
                state.mode = normalizeRouterMode(input.config.mode);
                if (!hasPersistedPermissions) {
                  state.permissions = state.mode === 'plan' ? 'ask' : 'full-access';
                }
              }
              if (typeof input.config.thinkingOptionId === 'string' && input.config.thinkingOptionId && input.config.thinkingOptionId !== 'default') {
                state.thinkingOptionId = input.config.thinkingOptionId;
              }
              const session = {
                id: input.sessionId,
                cwd: input.config.cwd,
                frontAgentId: input.config.env?.PASEO_AGENT_ID ?? null,
                workspaceId: input.config.env?.PASEO_WORKSPACE_ID ?? null,
                state,
                exhausted: false,
                pendingPermissions: new Map(),
                permissionSubscriptions: new Set(),
                pendingTurns: 0,
                activeBackingInterrupt: null,
                canceledByUser: false,
                turnQueue: Promise.resolve(),
                emit,
                publishMetrics: (routes) => publishMetrics(session, routes),
                emitConversation(chunk, item = chunk) {
                  const timestamp = new Date().toISOString();
                  if (session.conversationFile) {
                    try {
                      appendConversation(session.conversationFile, [{ item: chunk, timestamp }]);
                    } catch (error) {
                      session.warnConversation(error);
                    }
                  }
                  emit({ type: 'timeline.item', sessionId: session.id, item, timestamp });
                },
                warnConversation(error) {
                  if (session.conversationWarning) return;
                  session.conversationWarning = true;
                  emit({
                    type: 'timeline.item',
                    sessionId: session.id,
                    item: {
                      id: `router-conversation-warning:${randomUUID()}`,
                      type: 'notification',
                      level: 'warning',
                      message: `Router conversation storage is unavailable: ${error.message}`,
                    },
                  });
                },
                emitPersistence() {
                  emit({
                    type: 'session.persistence',
                    sessionId: input.sessionId,
                    persistence: { version: 1, data: session.state },
                  });
                },
              };
              sessions.set(input.sessionId, session);
              if (state.activeBackingAgentId) {
                backingToSession.set(state.activeBackingAgentId, session);
              }
              const backingIds = new Set([
                ...(state.activeBackingAgentId ? [state.activeBackingAgentId] : []),
                ...state.backingHistory,
              ]);
              state.childAgentIds = state.childAgentIds.filter((childId) => !backingIds.has(childId));
              for (const childId of state.childAgentIds) {
                childToSession.set(childId, { session, spawnedByBackingId: state.activeBackingAgentId });
              }

              emit({
                type: 'session.opened',
                requestId: input.requestId,
                sessionId: input.sessionId,
                capabilities: ROUTER_CAPABILITIES,
                restoration: 'core',
                persistence: { version: 1, data: state },
                cwd: input.config.cwd,
                title: input.config.title ?? 'Orchestrator Router',
              });
              if (conversationDirectory && session.frontAgentId && input.config.persist !== false) {
                try {
                  prepareConversationDirectory(conversationDirectory);
                  session.conversationFile = conversationFile(conversationDirectory, session.frontAgentId);
                } catch (error) {
                  session.warnConversation(error);
                }
              }
              if (input.history === 'replay') {
                let entries;
                try {
                  entries = session.conversationFile && readConversation(session.conversationFile);
                } catch (error) {
                  session.warnConversation(error);
                }
                if (!entries) {
                  const hasBacking = state.backingHistory.length > 0 || state.activeBackingAgentId;
                  const client = hasBacking ? await bounded(getClient, 3_000).catch(() => undefined) : undefined;
                  entries = await recoverConversation(session, client);
                  if (session.conversationFile && !session.conversationWarning) {
                    try {
                      appendConversation(session.conversationFile, entries);
                    } catch (error) {
                      session.warnConversation(error);
                    }
                  }
                }
                for (const entry of entries) emit({ ...entry, type: 'timeline.item', sessionId: session.id });
              }
              emitConfig(session);
              const routes = await loadRoutes(routesPath).catch(() => ({}));
              await publishMetrics(session, routes);
              if (state.activeBackingAgentId && state.contextUsage) {
                emit({ type: 'session.usage', sessionId: session.id, usage: state.contextUsage });
              }
              emit({ type: 'session.ready', requestId: input.requestId, sessionId: input.sessionId });
              return;
            }

            if (input.type === 'session.prompt') {
              const session = sessions.get(input.sessionId);
              if (!session) {
                emit({
                  type: 'session.prompt_result',
                  sessionId: input.sessionId,
                  clientMessageId: input.prompt.clientMessageId,
                  result: { type: 'failed', error: { message: `Unknown router session: ${input.sessionId}` } },
                });
                return;
              }
              if (compactions.has(session.frontAgentId ?? session.id)) {
                emit({
                  type: 'session.prompt_result',
                  sessionId: input.sessionId,
                  clientMessageId: input.prompt.clientMessageId,
                  result: { type: 'failed', error: { message: 'Wait for session compaction to finish.' } },
                });
                return;
              }
              session.pendingTurns += 1;
              const userText = extractPromptText(input.prompt);
              const turnId = randomUUID();
              emit({
                type: 'session.prompt_result',
                sessionId: input.sessionId,
                clientMessageId: input.prompt.clientMessageId,
                result: { type: 'turn', turnId },
              });
              const userItem = {
                id: `user:${input.prompt.clientMessageId}`,
                messageId: input.prompt.clientMessageId,
                type: 'user_message',
                text: userText,
                clientMessageId: input.prompt.clientMessageId,
              };
              const isSystemMessage = /^<paseo-system(?:>| version="1" kind="(?!user-message"))[\s\S]*\n<\/paseo-system>$/.test(userText);
              if (isSystemMessage) {
                emit({ type: 'timeline.item', sessionId: session.id, item: userItem });
              } else {
                session.emitConversation(userItem);
              }
              if (
                session.state.turnLedger.length === 0
                && !session.state.titleSummarized
                && !isSystemMessage
                && session.frontAgentId
                && userText
              ) {
                session.state.titleSummarized = true;
                session.emitPersistence();
                void summarizeAndApplySessionTitle(session, userText);
              }
              emit({ type: 'session.turn', sessionId: input.sessionId, turnId, state: 'started' });
              let finished = false;
              const emitTurnEvent = (event) => {
                if (event.type === 'session.turn' && !finished) {
                  finished = true;
                  session.pendingTurns -= 1;
                  session.turnAbort = null;
                }
                emit(event);
              };
              session.turnQueue = session.turnQueue
                .then(() => executePromptTurn(session, turnId, userText, emitTurnEvent))
                .catch((err) => {
                  emitTurnEvent({
                    type: 'session.turn',
                    sessionId: input.sessionId,
                    turnId,
                    ...(session.canceledByUser || err?.name === 'AbortError'
                      ? { state: 'canceled' }
                      : { state: 'failed', error: { message: err?.message || 'Unexpected router failure' } }),
                  });
                });
              return;
            }

            if (input.type === 'session.configure') {
              const session = sessions.get(input.sessionId);
              if (!session) {
                emit({ type: 'request.failed', requestId: input.requestId, error: { message: 'Unknown session' } });
                return;
              }
              let changed = false;
              if (isValidRouterMode(input.changes?.mode)) {
                const nextMode = normalizeRouterMode(input.changes.mode);
                if (nextMode !== session.state.mode) {
                  const prevBacking = session.state.activeBackingAgentId;
                  session.state.mode = nextMode;
                  if (prevBacking) {
                    session.state.activeBackingAgentId = null;
                    backingToSession.delete(prevBacking);
                    if (session.state.turnLedger.length > 0 && !session.state.pendingHandover) {
                      const historyLines = session.state.turnLedger
                        .map((t) => `User: ${t.userPrompt}\nAssistant: ${t.assistantReply}`)
                        .join('\n\n');
                      session.state.pendingHandover = {
                        text: `## Session Handover (Agent Switch)\n${historyLines}`,
                        compactedBy: 'agent-switch',
                      };
                    }
                    void getClient().then((c) => archiveBackingSilently(c, prevBacking)).catch(() => {});
                  }
                  changed = true;
                }
              }
              const rawThinking = input.changes && ('thinkingOptionId' in input.changes ? input.changes.thinkingOptionId : input.changes.thinking);
              if (rawThinking !== undefined) {
                const nextThinking = typeof rawThinking === 'string' && rawThinking && rawThinking !== 'default' ? rawThinking : null;
                if (nextThinking !== session.state.thinkingOptionId) {
                  session.state.thinkingOptionId = nextThinking;
                  changed = true;
                }
              }
              if (changed) {
                session.emitPersistence();
                emitConfig(session);
                const routes = await loadRoutes(routesPath).catch(() => ({}));
                await publishMetrics(session, routes);
              }
              emit({ type: 'request.completed', requestId: input.requestId });
              return;
            }

            if (input.type === 'session.permission') {
              const session = sessions.get(input.sessionId);
              const pending = session?.pendingPermissions.get(input.permissionId);
              if (!pending) throw new Error('This backing permission request is no longer pending.');
              if (pending.responding) throw new Error('An answer is already being sent for this permission request.');
              pending.responding = true;
              try {
                if (pending.syntheticAskQuestion) {
                  await pending.onResponse(input.response);
                  return;
                }
                try {
                  const client = await getClient();
                  if (typeof client.respondToPermissionAndWait === 'function') {
                    await client.respondToPermissionAndWait(pending.agentId, input.permissionId, input.response);
                    pending.resolve(input.permissionId);
                  } else {
                    await client.respondToPermission(pending.agentId, input.permissionId, input.response);
                    await bounded(() => pending.acknowledged, DEFAULT_TIMEOUT_MS);
                  }
                } catch {
                  throw new Error('The backing agent did not confirm the permission response.');
                }
                emitQuestionTrace(session, input.permissionId, pending.questions, input.response);
              } finally {
                pending.responding = false;
              }
              return;
            }

            if (input.type === 'session.interrupt') {
              const session = sessions.get(input.sessionId);
              if (session) {
                session.canceledByUser = true;
                session.turnAbort?.abort();
                cancelCompaction(session.frontAgentId ?? session.id);
                await session.activeBackingInterrupt?.();
                for (const [id, req] of [...session.pendingPermissions]) {
                  if (req.syntheticAskQuestion) {
                    req.acknowledge();
                    session.pendingPermissions.delete(id);
                    emit({ type: 'session.permission_resolved', sessionId: session.id, permissionId: id });
                  }
                }
              }
              emit({ type: 'request.completed', requestId: input.requestId });
              return;
            }

            if (input.type === 'session.close') {
              const session = sessions.get(input.sessionId);
              if (session) {
                for (const release of session.permissionSubscriptions) release();
                sessions.delete(input.sessionId);
                if (session.state.activeBackingAgentId) {
                  backingToSession.delete(session.state.activeBackingAgentId);
                }
              }
              emit({ type: 'request.completed', requestId: input.requestId });
              return;
            }

            if (input.type === 'session.archive') {
              const persisted = normalizePersistence(input.persistence);
              if (persisted.activeBackingAgentId) {
                try {
                  const client = await getClient();
                  await archiveBackingSilently(client, persisted.activeBackingAgentId);
                } catch {
                  // Best-effort cleanup.
                }
              }
              emit({ type: 'request.completed', requestId: input.requestId });
              return;
            }

            if ('requestId' in input && input.requestId) {
              emit({ type: 'request.completed', requestId: input.requestId });
            }
          },
          async close() {
            listeners.clear();
          },
        };
      },
    };
  }

  async function configureAgent({ agentId, permissions, thinkingOptionId }) {
    const routerSession = findSessionByAgentId(agentId);
    if (!routerSession) {
      throw new Error(`Router session not found for agent ${agentId}`);
    }
    let rotateBacking = false;
    if ((permissions === 'ask' || permissions === 'full-access') && permissions !== routerSession.state.permissions) {
      routerSession.state.permissions = permissions;
      rotateBacking = true;
    }
    if (thinkingOptionId !== undefined) {
      const nextThinking = typeof thinkingOptionId === 'string' && thinkingOptionId && thinkingOptionId !== 'default'
        ? thinkingOptionId
        : null;
      if (nextThinking !== routerSession.state.thinkingOptionId) {
        routerSession.state.thinkingOptionId = nextThinking;
        if (routerSession.state.activeBackingAgentId && !rotateBacking) {
          try {
            const client = await getClient();
            if (typeof client.setAgentThinkingOption === 'function') {
              await client.setAgentThinkingOption(routerSession.state.activeBackingAgentId, nextThinking);
            }
          } catch {
            // Best-effort live update; next candidate spawn will pick up thinkingOptionId.
          }
        }
      }
    }
    if (rotateBacking && routerSession.state.activeBackingAgentId) {
      const prevBacking = routerSession.state.activeBackingAgentId;
      routerSession.state.activeBackingAgentId = null;
      backingToSession.delete(prevBacking);
      if (routerSession.state.turnLedger.length > 0 && !routerSession.state.pendingHandover) {
        const historyLines = routerSession.state.turnLedger
          .map((t) => `User: ${t.userPrompt}\nAssistant: ${t.assistantReply}`)
          .join('\n\n');
        routerSession.state.pendingHandover = {
          text: `## Session Handover (Permissions Switch)\n${historyLines}`,
          compactedBy: 'permissions-switch',
        };
      }
      try {
        const client = await getClient();
        await archiveBackingSilently(client, prevBacking);
      } catch {
        // Ignore cleanup errors.
      }
    }
    routerSession.emitPersistence();
    const routes = await loadRoutes(routesPath).catch(() => ({}));
    await routerSession.publishMetrics?.(routes);
    return {
      agentId,
      permissions: routerSession.state.permissions,
      thinkingOptionId: routerSession.state.thinkingOptionId ?? null,
    };
  }

  return {
    createRegistration,
    trackChildForBacking,
    handleChildTurnFinished,
    compactAgent,
    subscribeCompaction,
    cancelCompaction,
    configureAgent,
    getActiveSessionCount: () => sessions.size,
    close: closeDaemonClient,
  };
}
