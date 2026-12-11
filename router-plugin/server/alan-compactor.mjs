import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ALAN_NON_CHAT_RE, compareTuples, normalizeAlanSlug, rankAlanMatch } from './core.mjs';

export const DEFAULT_ALAN_BASE_URL = 'https://alan.univ-grenoble-alpes.fr/api/v1';
const DEFAULT_DISCOVERY_TIMEOUT_MS = 5_000;
const DEFAULT_COMPACT_TIMEOUT_MS = 25_000;
const CACHE_TTL_MS = 5 * 60_000;

export const DEFAULT_COMPACTOR_CANDIDATES = [
  'alan/DeepSeek-V4.1-Flash',
  'alan/mimo-v26-flash-mopd',
  'alan/gpt-oss-120b',
  'alan/mistral-small-4-119b',
  'alan/ILAAS/.mistral-medium-latest',
  'alan/gemma-4-31b',
  'alan/qwen-3.8-27b',
  'alan/mellum2.1-12b-instruct',
  'alan/*',
];

let cachedModels = null;
let cachedAt = 0;

function isChatModel(entry) {
  if (!entry || typeof entry.id !== 'string' || !entry.id.trim()) return false;
  if (entry.preset === true) return false;
  if (entry.info?.is_active === false) return false;
  if (ALAN_NON_CHAT_RE.test(entry.id)) return false;
  if (typeof entry.name === 'string' && ALAN_NON_CHAT_RE.test(entry.name)) return false;
  return true;
}

function defaultCachePath(env = process.env) {
  const base = env.XDG_CACHE_HOME?.trim() || join(homedir(), '.cache');
  return join(base, 'opencode', 'alan-models.json');
}

async function readAlanCache(cachePath) {
  try {
    const raw = JSON.parse(await readFile(cachePath, 'utf8'));
    if (!Array.isArray(raw?.models)) return [];
    return raw.models
      .filter((m) => m && typeof m.id === 'string' && !ALAN_NON_CHAT_RE.test(m.id))
      .map((m) => m.id.trim());
  } catch {
    return [];
  }
}

export async function discoverAlanModelIds({
  env = process.env,
  fetchImpl = fetch,
  cachePath = defaultCachePath(env),
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  now = () => Date.now(),
  bypassCache = false,
  signal,
} = {}) {
  const apiKey = env.ALAN_API_KEY?.trim();
  const baseURL = (env.ALAN_BASE_URL?.trim() || DEFAULT_ALAN_BASE_URL).replace(/\/+$/, '');
  if (!bypassCache && cachedModels && now() - cachedAt < CACHE_TTL_MS) {
    return cachedModels;
  }
  if (apiKey) {
    try {
      const res = await fetchImpl(`${baseURL}/models`, {
        headers: { Authorization: `Bearer ${apiKey}` },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const body = await res.json();
        const items = Array.isArray(body?.data) ? body.data : [];
        const ids = [...new Set(items.filter(isChatModel).map((entry) => entry.id.trim()))];
        if (ids.length > 0) {
          cachedModels = ids;
          cachedAt = now();
          return ids;
        }
      }
    } catch {
      // Fall back to OpenCode's Alan cache.
    }
  }
  const fromDisk = await readAlanCache(cachePath);
  if (fromDisk.length > 0) {
    cachedModels = fromDisk;
    cachedAt = now();
    return fromDisk;
  }
  return [];
}

export function rankAlanCompactorModels(liveIds, preferences = DEFAULT_COMPACTOR_CANDIDATES) {
  const unique = [...new Set(liveIds.filter((id) => typeof id === 'string' && id.trim() && !ALAN_NON_CHAT_RE.test(id)))];
  if (!unique.length) return [];

  const ordered = [];
  const used = new Set();
  const add = (id) => {
    if (!used.has(id)) {
      used.add(id);
      ordered.push(id);
    }
  };

  for (const pref of preferences) {
    const bare = pref.startsWith('alan/') ? pref.slice('alan/'.length) : pref;
    if (bare === '*') {
      const rest = unique
        .filter((id) => !used.has(id))
        .sort((a, b) => compareTuples(rankAlanMatch(`alan/${a}`), rankAlanMatch(`alan/${b}`)));
      for (const id of rest) add(id);
      continue;
    }
    const exact = unique.find((id) => id === bare);
    if (exact) {
      add(exact);
      continue;
    }
    const slug = normalizeAlanSlug(`alan/${bare}`);
    if (!slug) continue;
    const matches = unique
      .filter((id) => normalizeAlanSlug(`alan/${id}`) === slug)
      .sort((a, b) => compareTuples(rankAlanMatch(`alan/${a}`), rankAlanMatch(`alan/${b}`)));
    for (const id of matches) add(id);
  }

  const remaining = unique
    .filter((id) => !used.has(id))
    .sort((a, b) => compareTuples(rankAlanMatch(`alan/${a}`), rankAlanMatch(`alan/${b}`)));
  for (const id of remaining) add(id);
  return ordered;
}

export function buildDeterministicHandover({
  failedCandidate,
  failureReason,
  turnLedger = [],
  interruptedTurn,
  rawHistoryText,
  workspaceSummary,
  activeChildren = [],
  pendingPrompt,
}) {
  const isManual = !failedCandidate;
  const lines = [
    isManual ? '## Session Handover (Compacted)' : '## Session Handover (Automatic Failover)',
    '',
    ...(failedCandidate
      ? [
          `The previous orchestrator (${failedCandidate.provider}/${failedCandidate.model}${failedCandidate.thinking ? `:${failedCandidate.thinking}` : ''}) failed and was replaced automatically.`,
          `- **Failure reason**: ${failureReason || 'Unknown model/provider error'}`,
        ]
      : [
          `Compacted session handover${failureReason ? ` (${failureReason})` : ''}.`,
        ]),
  ];

  if (turnLedger.length > 0) {
    lines.push('', '### Prior Completed Turns');
    for (const turn of turnLedger.slice(-8)) {
      lines.push(`- **User**: ${truncate(turn.userPrompt, 400)}`);
      if (turn.assistantReply) {
        lines.push(`  **Outcome**: ${truncate(turn.assistantReply, 600)}`);
      }
    }
  } else if (rawHistoryText) {
    lines.push('', '### Prior Conversation Summary', truncate(rawHistoryText, 4000));
  }

  if (interruptedTurn?.toolCalls?.length || interruptedTurn?.partialReply) {
    lines.push('', '### Interrupted Turn State');
    if (interruptedTurn.toolCalls?.length) {
      lines.push('Tool calls already attempted during the interrupted turn (do NOT blindly duplicate side effects):');
      for (const tc of interruptedTurn.toolCalls.slice(-15)) {
        lines.push(`- \`${tc.name}\` [${tc.status}]${tc.summary ? `: ${truncate(tc.summary, 200)}` : ''}`);
      }
    }
    if (interruptedTurn.partialReply) {
      lines.push(`- Partial assistant output before failure: ${truncate(interruptedTurn.partialReply, 500)}`);
    }
  }

  if (activeChildren.length > 0) {
    lines.push('', '### Child Agents Spawned in This Session');
    for (const child of activeChildren) {
      lines.push(`- \`${child.id}\` (${child.role ?? child.title ?? 'child'}, ${child.provider ?? 'unknown'}/${child.model ?? 'unknown'}, status: ${child.status ?? 'unknown'})`);
    }
    lines.push('Inspect existing child agents via Paseo before spawning replacements; do not duplicate active child work.');
  }

  if (workspaceSummary) {
    lines.push('', '### Current Workspace Git Status', '```', truncate(workspaceSummary, 1500), '```');
  }

  lines.push(
    '',
    '### Instructions for Recovery',
    pendingPrompt
      ? 'Reconcile the workspace state and any listed child agents first, avoid duplicating already-completed edits or delegations, and fulfill the pending user request below.'
      : 'Continue seamlessly from this compacted session state when the user sends their next message. Do not repeat already-completed edits or delegations.',
  );
  if (pendingPrompt) {
    lines.push('', '### Pending User Request', pendingPrompt);
  }
  return lines.join('\n');
}

function truncate(text, max) {
  if (typeof text !== 'string') return '';
  const clean = text.trim();
  return clean.length <= max ? clean : `${clean.slice(0, max - 1)}…`;
}

export async function compactSessionForHandover({
  routes,
  failedCandidate,
  failureReason,
  turnLedger = [],
  interruptedTurn,
  rawHistoryText,
  workspaceSummary,
  activeChildren = [],
  pendingPrompt,
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_COMPACT_TIMEOUT_MS,
  signal,
  onProgress,
}) {
  signal?.throwIfAborted();
  const deterministic = buildDeterministicHandover({
    failedCandidate,
    failureReason,
    turnLedger,
    interruptedTurn,
    rawHistoryText,
    workspaceSummary,
    activeChildren,
    pendingPrompt,
  });

  const fallback = () => {
    signal?.throwIfAborted();
    onProgress?.(deterministic);
    return { text: deterministic, compactedBy: 'deterministic-fallback', model: null };
  };
  const apiKey = env.ALAN_API_KEY?.trim();
  if (!apiKey || routes?.router?.recovery?.compactWithAlan === false) {
    return fallback();
  }

  const baseURL = (env.ALAN_BASE_URL?.trim() || DEFAULT_ALAN_BASE_URL).replace(/\/+$/, '');
  const preferences = routes?.router?.compactorCandidates ?? DEFAULT_COMPACTOR_CANDIDATES;
  const liveIds = await discoverAlanModelIds({ env, fetchImpl, signal });
  signal?.throwIfAborted();
  const ranked = rankAlanCompactorModels(liveIds, preferences);
  if (!ranked.length) {
    return fallback();
  }

  const systemPrompt = [
    'You are a precise session compaction router for an AI coding agent handover.',
    'Produce a concise, lossless Markdown handover brief so the next session/model can continue immediately without repeating completed work or duplicating side effects.',
    'Preserve EVERY exact file path, command, error message, decision, git status detail, and Paseo child agent ID.',
    'Use these exact sections:',
    '## Session Handover (Compacted)',
    '### Goal & Key Decisions',
    '### Completed Work',
    '### Interrupted Turn & Workspace State',
    '### Child Agents (IDs & Status)',
    '### Recovery Instructions',
    'Be factual and concise. Do not invent facts or omit any file paths or agent IDs.',
  ].join('\n');

  const rawTranscript = JSON.stringify({
    failedCandidate: failedCandidate ?? null,
    failureReason: failureReason ?? null,
    completedTurns: turnLedger.slice(-12),
    rawHistoryText: rawHistoryText ? rawHistoryText.slice(0, 32_000) : null,
    interruptedTurn: interruptedTurn ?? null,
    activeChildren,
    workspaceSummary: workspaceSummary ?? null,
    pendingPrompt: pendingPrompt ?? null,
  }, null, 2).slice(0, 48_000);

  for (const modelId of ranked.slice(0, 3)) {
    try {
      const res = await fetchImpl(`${baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: modelId,
          stream: true,
          temperature: 0.1,
          max_tokens: 1800,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: `Compact this session into a handover brief:\n\n${rawTranscript}` },
          ],
        }),
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) continue;
      const content = res.headers?.get('content-type')?.includes('text/event-stream')
        ? (await readAlanStream(res.body, onProgress)).trim()
        : (await res.json())?.choices?.[0]?.message?.content?.trim();
      signal?.throwIfAborted();
      if (content && content.length > 40) {
        const text = pendingPrompt ? `${content}\n\n### Pending User Request\n${pendingPrompt}` : content;
        onProgress?.(text);
        return {
          text,
          compactedBy: `alan/${modelId}`,
          model: modelId,
        };
      }
    } catch {
      signal?.throwIfAborted();
      // Try next Alan model.
    }
  }

  return fallback();
}

async function readAlanStream(body, onProgress) {
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (data === '[DONE]') return content;
      const event = JSON.parse(data);
      if (event.error) throw new Error('Alan compaction stream failed');
      const delta = event.choices?.[0]?.delta?.content;
      if (typeof delta === 'string' && delta) {
        content += delta;
        onProgress?.(content);
      }
    }
  }
  throw new Error('Alan compaction stream ended before completion');
}

export function resetAlanCacheForTest() {
  cachedModels = null;
  cachedAt = 0;
}
