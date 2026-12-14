import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { recoverConversation } from '../server/conversation.mjs';
import { ROUTER_FRONT_LABEL, ROUTER_ROLE_LABEL } from '../server/core.mjs';
import { createRouterEngine } from '../server/provider.mjs';

test('router replays more than 20 turns across a backing switch, cancellation and restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'paseo-conversation-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const routesPath = join(directory, 'routes.json');
  await writeFile(routesPath, JSON.stringify({
    roles: { orchestrator: { candidates: [{ provider: 'codex', model: 'test-model' }] } },
  }));
  const backings = new Map();
  const subscribers = new Set();
  let sendCount = 0;
  const client = {
    async listProviderModels() {
      return { provider: 'codex', error: null, models: [{ id: 'test-model' }] };
    },
    async createAgent(config) {
      const id = `backing-${backings.size}`;
      const agent = {
        id, provider: config.provider, model: config.model, currentModeId: config.modeId,
        options: config.providerOptions, status: 'idle',
      };
      backings.set(id, agent);
      return agent;
    },
    async fetchAgent(id) { return { agent: backings.get(id) }; },
    async archiveAgent(id) { backings.get(id).archivedAt = '2026-01-01'; },
    async cancelAgent() {},
    subscribe(callback) {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    async sendAgentMessage(agentId, text) {
      const number = ++sendCount;
      const emit = (event) => {
        for (const listener of subscribers) listener({ type: 'agent_stream', agentId, event });
      };
      const chunk = (text) => emit({
        type: 'timeline', item: { type: 'assistant_message', messageId: `reply-${number}`, text },
      });
      queueMicrotask(() => {
        chunk('Answer ');
        if (text.endsWith('interrupt me')) return;
        chunk(String(number));
        emit({ type: 'turn_completed' });
      });
    },
  };
  const createEngine = () => createRouterEngine({
    routesPath, conversationDirectory: directory, connectClient: async () => ({ client }),
    discoverAlanFn: async () => [], policyLoader: async () => undefined,
  });
  let engine = createEngine();
  const open = async (sessionId, history, persistence) => {
    const connection = await engine.createRegistration().connect();
    const events = [];
    connection.onEvent((event) => events.push(structuredClone(event)));
    await connection.send({
      type: 'session.open', requestId: sessionId, sessionId, history, persistence,
      config: { cwd: directory, env: { PASEO_AGENT_ID: 'persistent-front' }, persist: true },
    });
    const prompt = async (clientMessageId, text, interrupt = false) => {
      const answerCount = sendCount + 1;
      await connection.send({
        type: 'session.prompt', sessionId,
        prompt: { clientMessageId, input: { type: 'message', content: [{ type: 'text', text }] } },
      });
      const turnId = events.findLast((event) => event.type === 'session.turn').turnId;
      if (interrupt) {
        await waitFor(() => events.some(({ item }) => item?.id?.endsWith(`:reply-${answerCount}`)));
        await connection.send({ type: 'session.interrupt', sessionId, requestId: 'interrupt' });
      }
      await waitFor(() => events.some((event) => event.type === 'session.turn'
        && event.turnId === turnId && event.state === (interrupt ? 'canceled' : 'completed')));
    };
    return { connection, events, prompt };
  };
  const first = await open('initial-adapter-session', 'skip');
  for (let index = 1; index <= 21; index++) await first.prompt(`p-${index}`, `Question ${index}`);
  await first.connection.send({
    type: 'session.configure', sessionId: 'initial-adapter-session', requestId: 'switch',
    changes: { mode: 'build' },
  });
  await first.prompt('p-22', 'Question 22');
  await first.prompt('p-interrupted', 'interrupt me', true);
  assert.equal(backings.size, 2);

  const persistence = first.events.findLast((event) => event.type === 'session.persistence').persistence;
  assert.equal(persistence.data.turnLedger.length, 20);
  await first.connection.close();
  await engine.close();
  engine = createEngine();
  t.after(() => engine.close());
  const resumed = await open('restarted-adapter-session', 'replay', persistence);
  const messages = (events) => events.flatMap(({ item }) =>
    ['user_message', 'assistant_message'].includes(item?.type) ? [item] : []);
  const live = [...new Map(messages(first.events).map((item) => [item.id, item])).values()];
  assert.deepEqual(messages(resumed.events), live);
  assert.equal(live.length, 46);
  assert.equal(live[0].text, 'Question 1');
  assert.equal(live.at(-2).text, 'interrupt me');
  assert.equal(live.at(-1).text, 'Answer ');
  assert.equal(sendCount, 23);
  await resumed.prompt('p-followup', 'Question after restart');
  const followup = messages(resumed.events).slice(live.length);
  assert.equal(followup.filter((item) => item.type === 'user_message').length, 1);
  assert.equal(followup.at(-1).text, 'Answer 24');
  assert.equal(backings.size, 2);
});

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail('Timed out waiting for the router turn');
}

test('legacy replay matches the ledger to verified backing messages and excludes handover text', async () => {
  const frontAgentId = 'front';
  const row = (item) => ({ item, timestamp: '2026-01-01T00:00:00.000Z' });
  const dispatch = (callId, text, sender = frontAgentId) => row({
    type: 'tool_call', callId, agentMessage: { event: 'message', sender: { id: sender }, text },
  });
  const answer = (messageId, text) => row({ type: 'assistant_message', messageId, text });
  const session = {
    frontAgentId, cwd: '/workspace',
    state: {
      activeBackingAgentId: 'recent',
      backingHistory: ['old'],
      turnLedger: [{ userPrompt: 'Latest question', assistantReply: 'Latest answer' }],
    },
  };
  const fetched = [];
  const client = {
    async fetchAgentTimeline(id, { cursor }) {
      fetched.push([id, cursor?.seq]);
      return {
        epoch: 'E',
        agent: { cwd: '/workspace', labels: { [ROUTER_FRONT_LABEL]: frontAgentId, [ROUTER_ROLE_LABEL]: 'orchestrator' } },
        hasOlder: id === 'old' && !cursor,
        startCursor: { epoch: 'E', seq: 4 },
        entries: id === 'recent'
          ? [dispatch('id-2', '## Session Handover (Agent Switch)\nPrevious work\n\n### Pending User Request\nLatest question'), answer('a2', 'Latest answer')]
          : cursor
            ? [dispatch('id-1', 'Read /router.md and follow it for this session.\n\nOlder question')]
            : [answer('a1', 'Older answer'), dispatch('internal', 'internal notice', 'child'), answer('internal-answer', 'Internal answer')],
      };
    },
  };
  const recovered = await recoverConversation(session, client);
  assert.deepEqual(recovered.map(({ item }) => item.text),
    ['Older question', 'Older answer', 'Latest question', 'Latest answer']);
  assert.ok(fetched.some(([id, seq]) => id === 'old' && seq === 4));
  const fallback = await recoverConversation(session, undefined);
  assert.deepEqual(fallback.map(({ item }) => item.text), ['Latest question', 'Latest answer']);
});
