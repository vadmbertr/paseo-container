import assert from 'node:assert/strict';
import test from 'node:test';
import { alanParamScore } from '../router-plugin/server/core.mjs';
import { launchRole } from './paseo-role.mjs';

const modeLists = {
  codex: [{ id: 'auto' }, { id: 'full-access', isUnattended: true }],
  opencode: [{ id: 'build' }, { id: 'plan' }, { id: 'orchestrator' }],
  vibe: [
    { id: 'ask' },
    { id: 'accept-edits' },
    { id: 'auto-approve', isUnattended: true },
  ],
};

const checksCatalog = (provider) => ['vibe', 'antigravity'].includes(provider);

function fixture(parentProvider, parentMode, provider, mode, selector = 'test', parentOptions) {
  const parent = {
    id: 'parent', provider: parentProvider, currentModeId: parentMode,
    workspaceId: 'workspace', cwd: '/workspace/project',
    ...(parentOptions ? { options: parentOptions } : {}),
    availableModes: modeLists[parentProvider],
  };
  const calls = [];
  const client = {
    async fetchAgent() { return { agent: parent }; },
    async listProviderModels(provider) {
      calls.push(['catalog', provider]);
      return { provider, error: null, models: [{ id: 'model' }] };
    },
    async listProviderModes(provider, { cwd }) {
      calls.push(['modes', provider, cwd]);
      return { provider, error: null, modes: modeLists[provider] };
    },
    async createAgent(config) {
      calls.push(['create', config.modeId, config.providerOptions]);
      return {
        ...config, id: 'child', currentModeId: config.modeId, status: 'idle',
        options: config.providerOptions, availableModes: modeLists[config.provider] ?? [{ id: config.modeId }],
        labels: { 'paseo.parent-agent-id': config.callerAgentId },
      };
    },
    async sendAgentMessage(...args) { calls.push(['send', ...args]); },
  };
  const routes = { roles: { [selector]: { candidates: [{ provider, model: 'model' }] } } };
  return {
    calls, client, parent, candidates: routes.roles[selector].candidates,
    launch: () => launchRole({ client, routes, selector, parentId: 'parent', prompt: 'bounded task', mode }),
  };
}

for (const [parent, parentMode, child, requested, expected, options] of [
  ['opencode', 'orchestrator', 'opencode', 'plan', 'plan'],
  ['opencode', 'orchestrator', 'opencode', 'build', 'build'],
  ['opencode', 'orchestrator', 'opencode', undefined, 'build'],
  ['opencode', 'build', 'opencode', undefined, 'build'],
  ['opencode', 'plan', 'opencode', undefined, 'plan'],
  ['opencode', 'custom', 'opencode', undefined, 'custom'],
  ['opencode', 'orchestrator', 'vibe', 'build', 'accept-edits'],
  ['opencode', 'orchestrator', 'vibe', 'plan', 'ask'],
  ['vibe', 'accept-edits', 'vibe', 'build', 'accept-edits'],
  ['vibe', 'accept-edits', 'vibe', 'plan', 'ask'],
  ['vibe', 'accept-edits', 'opencode', undefined, 'build'],
  ['vibe', 'ask', 'opencode', undefined, 'plan'],
]) {
  test(`${parent}/${parentMode} -> ${child} (${requested ?? 'implicit'}): ${expected}`, async () => {
    const { calls, launch } = fixture(parent, parentMode, child, requested);
    assert.deepEqual(await launch(), { agentId: 'child', provider: child, model: 'model' });
    assert.deepEqual(calls, [
      ['catalog', child],
      ...(checksCatalog(child) ? [['modes', child, '/workspace/project']] : []),
      ['create', expected, child === 'opencode' && parentMode === 'custom' ? { auto_accept: false } : (options ?? { auto_accept: false })],
      ['send', 'child', 'bounded task', { sourceAgentId: 'parent' }],
    ]);
  });
}

for (const [child, attendedMode, attendedOptions, planMode, planOptions] of [
  ['opencode', 'build', { auto_accept: false }, 'plan', { auto_accept: false }],
  ['vibe', 'accept-edits', { auto_accept: false }, 'ask', { auto_accept: false }],
]) {
  test(`the orchestrator route preserves attended build permissions on ${child}`, async () => {
    const { calls, launch } = fixture('opencode', 'build', child, 'build', 'orchestrator');
    await launch();
    assert.deepEqual(calls.slice(0, -1), [
      ['catalog', child],
      ...(checksCatalog(child) ? [['modes', child, '/workspace/project']] : []),
      ['create', attendedMode, attendedOptions],
    ]);
    const [operation, childId, task] = calls.at(-1);
    assert.equal(operation, 'send');
    assert.equal(childId, 'child');
    assert.equal(task, 'Read /opt/paseo-box-config/paseo/orchestrator.md and follow it for this session, subject to the current permission mode.\n\nKeep the permission settings selected by the parent for this session.\n\nbounded task');
  });

  test(`the orchestrator route keeps plan mode attended on ${child}`, async () => {
    const { calls, launch } = fixture('opencode', 'build', child, 'plan', 'orchestrator');
    await launch();
    assert.deepEqual(calls.slice(0, -1), [
      ['catalog', child],
      ...(checksCatalog(child) ? [['modes', child, '/workspace/project']] : []),
      ['create', planMode, planOptions],
    ]);
    const [operation, childId, task] = calls.at(-1);
    assert.equal(operation, 'send');
    assert.equal(childId, 'child');
    assert.equal(task, 'Read /opt/paseo-box-config/paseo/orchestrator.md and follow it for this session, subject to the current permission mode.\n\nKeep the permission settings selected by the parent for this session.\n\nbounded task');
  });

  test(`Plan cannot launch a build child on ${child}`, async () => {
    const { calls, launch } = fixture('opencode', 'plan', child, 'build');
    await assert.rejects(launch(), /Plan parent cannot delegate implementation/);
    assert.deepEqual(calls, []);
  });
}

for (const [parent, parentMode, parentOptions] of [
  ['opencode', 'orchestrator', { auto_accept: true }],
  ['vibe', 'auto-approve'],
  ['vibe', 'auto-approve', { auto_accept: true }],
]) {
  for (const [child, expectedMode, expectedOptions] of [
    ['opencode', 'orchestrator', { auto_accept: true }],
    ['vibe', 'auto-approve', { auto_accept: true }],
  ]) {
    test(`full-access parent ${parent}/${parentMode} delegates unattended build child on ${child}`, async () => {
      const { calls, launch } = fixture(parent, parentMode, child, 'build', 'fixer', parentOptions);
      await launch();
      assert.deepEqual(calls, [
        ['catalog', child],
        ['modes', child, '/workspace/project'],
        ['create', expectedMode, expectedOptions],
        ['send', 'child', 'bounded task', { sourceAgentId: 'parent' }],
      ]);
    });
  }
}

test('custom modes cannot opt into a more permissive child mode', async () => {
  const { calls, launch } = fixture('opencode', 'custom', 'opencode', 'build');
  await assert.rejects(launch(), /unrecognized parent mode/);
  assert.deepEqual(calls, []);
});

for (const [provider, mode, parentOptions] of [
  ['opencode', 'build', { auto_accept: true }],
  ['vibe', 'auto-approve', { auto_accept: false }],
]) {
  test(`refuses non-orchestrator automatic parent ${provider}/${mode}`, async () => {
    const { calls, launch } = fixture(provider, mode, 'opencode', undefined, 'test', parentOptions);
    await assert.rejects(launch(), /Refusing to delegate using an automatic approval mode/);
    assert.deepEqual(calls, []);
  });
}

for (const failure of ['not offered', 'flagged unattended', 'error response', 'throws', 'method missing']) {
  test(`skips a Vibe ACP candidate when the required mode check fails: ${failure}`, async () => {
    const { calls, client, candidates, launch } = fixture('opencode', 'build', 'vibe');
    if (failure === 'method missing') {
      delete client.listProviderModes;
    } else {
      client.listProviderModes = async (provider, { cwd }) => {
        calls.push(['modes', provider, cwd]);
        if (failure === 'throws') throw new Error('unavailable');
        if (failure === 'error response') return { provider, error: 'unavailable' };
        const modes = failure === 'not offered'
          ? [{ id: 'auto-approve', isUnattended: true }]
          : [{ id: 'accept-edits', isUnattended: true }];
        return { provider, modes };
      };
    }

    candidates.push({ provider: 'opencode', model: 'model' });
    assert.deepEqual(await launch(), { agentId: 'child', provider: 'opencode', model: 'model' });
    assert.deepEqual(calls, [
      ['catalog', 'vibe'],
      ...(failure === 'method missing' ? [] : [['modes', 'vibe', '/workspace/project']]),
      ['catalog', 'opencode'],
      ['create', 'build', { auto_accept: false }],
      ['send', 'child', 'bounded task', { sourceAgentId: 'parent' }],
    ]);
  });
}

test('an exhausted route reports the missing Vibe ACP mode', async () => {
  const { calls, client, launch } = fixture('opencode', 'build', 'vibe');
  client.listProviderModes = async (provider) => ({ provider, modes: [{ id: 'auto-approve', isUnattended: true }] });
  await assert.rejects(launch(), /Route exhausted:.*vibe does not offer a verified attended `accept-edits` mode/);
  assert.deepEqual(calls, [['catalog', 'vibe']]);
});

for (const [child, overrides] of [
  ['opencode', { options: { auto_accept: false } }],
  ['vibe', { options: { auto_accept: false } }],
]) {
  test(`rejects a full-access orchestrator child on ${child} with ${JSON.stringify(overrides)}`, async () => {
    const { calls, client, launch } = fixture('opencode', 'orchestrator', child, 'build', 'orchestrator', { auto_accept: true });
    const createAgent = client.createAgent;
    client.createAgent = async (config) => ({ ...await createAgent(config), ...overrides });
    await assert.rejects(launch(), /Created agent did not match the requested route.*No prompt sent; inspect Paseo/);
    assert.equal(calls.some(([op]) => op === 'send'), false);
  });
}

test('rejects an attended Vibe child that Paseo reports with auto_accept true', async () => {
  const { calls, client, launch } = fixture('opencode', 'orchestrator', 'vibe', 'build', 'fixer', { auto_accept: false });
  const createAgent = client.createAgent;
  client.createAgent = async (config) => ({ ...await createAgent(config), options: { auto_accept: true } });
  await assert.rejects(launch(), /Created agent did not match the requested route.*No prompt sent; inspect Paseo/);
  assert.equal(calls.some(([op]) => op === 'send'), false);
});

test('Alan routes resolve across ARES/ILAAS/bare prefixes dynamically', async () => {
  const { client, candidates, launch } = fixture('opencode', 'orchestrator', 'opencode', 'plan', 'explorer', { auto_accept: true });
  client.listProviderModels = async (provider) => ({
    provider,
    error: null,
    models: [{ id: 'alan/ILAAS/.gpt-oss-120b' }, { id: 'alan/qwen-3.8-27b' }],
  });
  candidates.splice(0, 1, { provider: 'opencode', model: 'alan/gpt-oss-120b' });
  assert.deepEqual(await launch(), { agentId: 'child', provider: 'opencode', model: 'alan/ILAAS/.gpt-oss-120b' });
});

test('Alan slug matching prefers bare/ARES over ILAAS when both serve the same weights', async () => {
  const { client, candidates, launch } = fixture('opencode', 'orchestrator', 'opencode', 'plan', 'explorer', { auto_accept: true });
  client.listProviderModels = async (provider) => ({
    provider,
    error: null,
    models: [{ id: 'alan/ILAAS/.qwen-3.8-27b' }, { id: 'alan/qwen-3.8-27b' }],
  });
  candidates.splice(0, 1, { provider: 'opencode', model: 'alan/ARES/qwen-3.8-27b' });
  assert.deepEqual(await launch(), { agentId: 'child', provider: 'opencode', model: 'alan/qwen-3.8-27b' });
});

test('alan/* wildcard selects the best live Alan chat model and ignores non-chat models', async () => {
  assert.equal(alanParamScore('alan/DeepSeek-V4.1-Flash'), 763);
  assert.equal(alanParamScore('alan/ARES/mimo-v26-flash-mopd'), 309);
  assert.equal(alanParamScore('alan/ILAAS/.mistral-medium-latest'), 128);
  assert.equal(alanParamScore('alan/gpt-oss-120b'), 120);

  const { client, candidates, launch } = fixture('opencode', 'orchestrator', 'opencode', 'plan', 'explorer', { auto_accept: true });
  client.listProviderModels = async (provider) => ({
    provider,
    error: null,
    models: [
      { id: 'alan/ares-bge-m3' },
      { id: 'alan/ARES/alan-transcript' },
      { id: 'alan/ILAAS/.llama-3.1-8b' },
      { id: 'alan/qwen-4-72b' },
      { id: 'alan/mimo-v26-flash-mopd' },
      { id: 'alan/DeepSeek-V4.1-Flash' },
    ],
  });
  candidates.splice(0, 1,
    { provider: 'opencode', model: 'alan/*' },
  );
  assert.deepEqual(await launch(), { agentId: 'child', provider: 'opencode', model: 'alan/DeepSeek-V4.1-Flash' });
});

test('alan/* falls through to Mistral candidates when Alan has no chat models', async () => {
  const { client, candidates, launch } = fixture('opencode', 'orchestrator', 'opencode', 'plan', 'explorer', { auto_accept: true });
  client.listProviderModels = async (provider) => ({
    provider,
    error: null,
    models: provider === 'opencode' ? [{ id: 'alan/ares-bge-m3' }, { id: 'mistral/mistral-small-latest' }] : [{ id: 'mistral-large-4-0' }],
  });
  candidates.splice(0, 1,
    { provider: 'opencode', model: 'alan/*' },
    { provider: 'opencode', model: 'mistral/mistral-small-latest' },
  );
  assert.deepEqual(await launch(), { agentId: 'child', provider: 'opencode', model: 'mistral/mistral-small-latest' });
});

test('unattended planning skips a provider that cannot enforce read-only access', async () => {
  const { calls, candidates, launch } = fixture('opencode', 'orchestrator', 'vibe', 'plan', 'explorer', { auto_accept: true });
  candidates.push({ provider: 'opencode', model: 'model' });
  assert.equal((await launch()).provider, 'opencode');
  assert.deepEqual(calls.slice(0, -1), [
    ['catalog', 'vibe'],
    ['catalog', 'opencode'],
    ['modes', 'opencode', '/workspace/project'],
    ['create', 'plan', { auto_accept: true, permission: { edit: 'deny', bash: 'deny', task: 'deny', repo_clone: 'deny' } }],
  ]);
  assert.match(calls.at(-1)[2], /read-only planning task/);
});

test('rejects an unattended plan that lost its enforced read-only options', async () => {
  const { calls, client, launch } = fixture('opencode', 'orchestrator', 'opencode', 'plan', 'explorer', { auto_accept: true });
  const create = client.createAgent;
  client.createAgent = async (config) => ({ ...await create(config), options: { auto_accept: true } });
  await assert.rejects(launch(), /No prompt sent/);
  assert.equal(calls.some(([operation]) => operation === 'send'), false);
});

test('Codex specialists suppress synthetic plan approval only for unattended read-only work', async () => {
  for (const [mode, parentOptions, expectedOptions] of [
    ['orchestrator', { auto_accept: true }, { plan_mode: false, sandbox_mode: 'read-only', approval_policy: 'never' }],
    ['build', { auto_accept: false }, { plan_mode: true, sandbox_mode: 'read-only' }],
  ]) {
    const { calls, launch } = fixture('opencode', mode, 'codex', 'plan', 'explorer', parentOptions);
    await launch();
    assert.deepEqual(calls.find(([operation]) => operation === 'create'), [
      'create', mode === 'orchestrator' ? 'full-access' : 'auto', expectedOptions,
    ]);
    assert.equal(calls.filter(([operation]) => operation === 'send').length, 1);
  }
});

test('launcher rejects an unattended Codex child if Plan mode was re-enabled', async () => {
  const { calls, client, launch } = fixture('opencode', 'orchestrator', 'codex', 'plan', 'explorer', { auto_accept: true });
  const create = client.createAgent;
  client.createAgent = async (config) => ({ ...await create(config), options: { ...config.providerOptions, plan_mode: true } });
  await assert.rejects(launch(), /No prompt sent/);
  assert.equal(calls.filter(([operation]) => operation === 'send').length, 0);
});
