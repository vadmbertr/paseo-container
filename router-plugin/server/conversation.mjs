import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROUTER_FRONT_LABEL, ROUTER_ROLE_LABEL } from './core.mjs';

export function conversationFile(directory, agentId) {
  const key = createHash('sha256').update(agentId).digest('hex');
  return join(directory, `${key}.jsonl`);
}

export function readConversation(file) {
  let contents;
  try {
    contents = readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  const entries = [];
  for (const line of contents.split('\n')) {
    if (!line) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      // An interrupted append can leave one incomplete line.
      continue;
    }
    const { item } = entry ?? {};
    if (!item || typeof item.id !== 'string' || typeof item.text !== 'string'
      || !['user_message', 'assistant_message'].includes(item.type)) continue;
    entries.push(entry);
  }
  return entries.length > 0 ? projectConversation(entries) : null;
}

function projectConversation(entries) {
  const messages = new Map();
  for (const entry of entries) {
    const previous = messages.get(entry.item.id);
    if (previous && entry.item.type === 'assistant_message') previous.item.text += entry.item.text;
    else if (!previous) messages.set(entry.item.id, { ...entry, item: { ...entry.item } });
  }
  return [...messages.values()];
}

export function appendConversation(file, entries) {
  if (entries.length === 0) return;
  // Start with a newline so new records remain readable after an interrupted write.
  appendFileSync(file, '\n' + entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 });
}

export function prepareConversationDirectory(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
}

function legacyPrompt(text) {
  const unwrapped = text
    .replace(/^Read [^\n]+ and follow it for this session(?:, subject to the current permission mode)?\.\n\n/, '')
    .replace(/^<(session-instructions|session-policy)>\n[\s\S]*?\n<\/\1>\n\n/, '')
    .replace(/^Keep the permission settings selected by the parent for this session\.\n\n/, '');
  if (!unwrapped.startsWith('## Session Handover (')) return { text: unwrapped, handover: false };
  const marker = '\n\n### Pending User Request\n';
  const boundary = unwrapped.indexOf(marker);
  return { text: boundary >= 0 ? unwrapped.slice(boundary + marker.length) : '', handover: true };
}

async function readBackingTurns(client, session, backingId, signal) {
  const pages = [];
  let cursor;
  do {
    if (signal.aborted) break;
    const page = await client.fetchAgentTimeline(backingId, {
      direction: cursor ? 'before' : 'tail', cursor, limit: 200, timeout: 2_500,
    });
    const labels = page?.agent?.labels;
    if (page?.error || labels?.[ROUTER_FRONT_LABEL] !== session.frontAgentId
      || labels[ROUTER_ROLE_LABEL] !== 'orchestrator'
      || page.agent.cwd !== session.cwd
      || (session.workspaceId && page.agent.workspaceId !== session.workspaceId)) return [];
    if (cursor && (page.epoch !== cursor.epoch || page.staleCursor || page.reset)) break;
    pages.push(page.entries ?? []);
    const next = page.hasOlder ? page.startCursor : null;
    if (cursor && next && next.seq >= cursor.seq) break;
    cursor = next;
  } while (cursor);

  const turns = [];
  let turn;
  for (const row of pages.reverse().flat()) {
    const { item, timestamp, seqStart } = row;
    if (item.type === 'user_message' || item.agentMessage) {
      turn = null;
      const message = item.agentMessage;
      if (message?.sender?.id !== session.frontAgentId || message.event !== 'message'
        || typeof message.text !== 'string') continue;
      const prompt = legacyPrompt(message.text);
      if (!prompt.text || prompt.text.startsWith('[Router child handoff]')) continue;
      const id = `legacy:${backingId}:${item.callId ?? seqStart}`;
      turn = {
        ...prompt,
        user: { item: { id, type: 'user_message', text: prompt.text }, timestamp },
        replies: [],
      };
      turns.push(turn);
    } else if (turn && item.type === 'assistant_message' && item.text) {
      const id = `${backingId}:${item.messageId ?? seqStart}`;
      turn.replies.push({ item: { id, type: 'assistant_message', text: item.text }, timestamp });
    }
  }
  return turns;
}

export async function recoverConversation(session, client) {
  const { activeBackingAgentId, backingHistory } = session.state;
  const turnLedger = session.state.turnLedger.filter((turn) => typeof turn?.userPrompt === 'string');
  const ids = [...new Set([...backingHistory, activeBackingAgentId].filter(Boolean))];
  const signal = AbortSignal.timeout(5_000);
  const results = typeof client?.fetchAgentTimeline === 'function' && session.frontAgentId
    ? await Promise.all(ids.map((id) => readBackingTurns(client, session, id, signal).catch(() => [])))
    : [];
  const turns = [];
  for (const turn of results.flat()) {
    const previous = turns.at(-1);
    if (turn.handover && previous?.text === turn.text) previous.replies.push(...turn.replies);
    else turns.push(turn);
  }

  // The ledger is a suffix. Match from the end so repeated questions keep their own positions.
  const matches = new Map();
  let bound = turns.length;
  for (let index = turnLedger.length - 1; index >= 0; index--) {
    const { userPrompt, assistantReply } = turnLedger[index];
    for (let candidate = bound - 1; candidate >= 0; candidate--) {
      const turn = turns[candidate];
      if (turn.text !== userPrompt || (assistantReply && turn.replies.length > 0
        && !turn.replies.at(-1).item.text.endsWith(assistantReply))) continue;
      if (assistantReply && !turn.replies.length) {
        turn.replies.push({
          item: { id: `${turn.user.item.id}:reply`, type: 'assistant_message', text: assistantReply },
          timestamp: turn.user.timestamp,
        });
      }
      matches.set(index, candidate);
      bound = candidate;
      break;
    }
  }

  const entries = [];
  let cursor = 0;
  for (const [index, turn] of turnLedger.entries()) {
    const match = matches.get(index);
    if (match !== undefined) {
      for (; cursor <= match; cursor++) entries.push(turns[cursor].user, ...turns[cursor].replies);
    } else {
      const id = `legacy:ledger:${index}`;
      entries.push({ item: { id, type: 'user_message', text: turn.userPrompt } });
      if (turn.assistantReply) {
        entries.push({ item: { id: `${id}:reply`, type: 'assistant_message', text: turn.assistantReply } });
      }
    }
  }
  for (; cursor < turns.length; cursor++) entries.push(turns[cursor].user, ...turns[cursor].replies);
  return projectConversation(entries);
}
