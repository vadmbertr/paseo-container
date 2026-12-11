import assert from 'node:assert/strict';
import test from 'node:test';
import { ROLE_FINISH_KEY } from '../server/core.mjs';
import { createRouterEngine } from '../server/provider.mjs';

for (const [initialParent, activeBacking, outcome] of [
  ['ordinary', undefined, { kind: 'completed' }],
  ['original', 'original', { kind: 'failed', error: { message: 'provider disconnected' } }],
  ['original', 'replacement', { kind: 'canceled' }],
]) {
  test(`CLI role delivers one ${outcome.kind} notice to ${activeBacking ?? initialParent}`, async () => {
    const sent = [];
    const recipientId = activeBacking ? 'front' : initialParent;
    const child = {
      id: 'specialist',
      provider: 'opencode',
      workspaceId: 'ws',
      parentAgentId: initialParent,
      metadata: { [ROLE_FINISH_KEY]: initialParent },
    };
    const engine = createRouterEngine({
      discoverAlanFn: async () => [],
      connectClient: async () => ({
        async sendAgentMessage(...args) { sent.push(args); },
        async setAgentMetadata(id, patch) {
          assert.equal(id, child.id);
          Object.assign(child.metadata, patch);
        },
      }),
    });
    try {
      if (activeBacking) {
        const connection = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
        await connection.send({
          type: 'session.open',
          requestId: 'open',
          sessionId: 'router',
          config: { cwd: '/workspace', env: { PASEO_AGENT_ID: 'front', PASEO_WORKSPACE_ID: 'ws' } },
          persistence: {
            version: 1,
            data: { activeBackingAgentId: activeBacking, backingHistory: ['original', activeBacking] },
          },
        });
        // A native daemon notification covers an untagged child under an unchanged backing.
        if (initialParent === activeBacking) {
          assert.equal(engine.trackChildForBacking(initialParent, child.id, 'front'), true);
          await engine.handleChildTurnFinished({ ...child, metadata: {} }, outcome);
          assert.equal(sent.length, 0);
        }
      }
      await Promise.all([
        engine.handleChildTurnFinished(child, outcome),
        engine.handleChildTurnFinished(child, outcome),
      ]);
      await engine.handleChildTurnFinished(child, outcome);
      assert.equal(sent.length, 1);
      const [[recipient, summary, options]] = sent;
      assert.equal(recipient, recipientId);
      assert.match(summary, new RegExp(`finished with outcome: ${outcome.kind}`));
      assert.deepEqual(options, { sourceAgentId: child.id, messageId: 'router-role-finish:specialist' });
    } finally {
      await engine.close();
    }
  });
}

test('rotating a backing agent keeps its specialists outside the daemon archive cascade', async () => {
  const calls = [];
  const engine = createRouterEngine({
    compactFn: async () => ({ text: 'Handover', compactedBy: 'test' }),
    discoverAlanFn: async () => [],
    gitStatusFn: async () => '',
    connectClient: async () => ({
      async cancelAgent(id) { calls.push(['cancel', id]); },
      async archiveAgent(id) { calls.push(['archive', id]); },
      async fetchAgents(query) {
        assert.equal(query.includeBackground, true);
        assert.equal(query.filter.labels['paseo.parent-agent-id'], 'original');
        return { entries: [{ agent: { id: 'specialist' } }] };
      },
    }),
  });
  try {
    const connection = await engine.createRegistration().connect({ versions: [1], capabilities: [] });
    await connection.send({
      type: 'session.open',
      requestId: 'open',
      sessionId: 'router',
      config: { cwd: '/workspace', env: { PASEO_AGENT_ID: 'front', PASEO_WORKSPACE_ID: 'ws' } },
      persistence: { version: 1, data: { activeBackingAgentId: 'original' } },
    });
    const result = await engine.compactAgent({ agentId: 'front', targetProvider: 'opencode', targetModel: 'test' });
    assert.equal(result.mode, 'in-place');
    assert.deepEqual(calls, [['cancel', 'original']]);
  } finally {
    await engine.close();
  }
});
