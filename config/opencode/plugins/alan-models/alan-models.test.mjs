import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createAlanPlugin,
  discoverAlanModels,
  isChatModel,
  toOpenCodeModel,
} from "./index.mjs";

const samplePayload = {
  data: [
    { id: "albator", name: "Albator", preset: true, info: { is_active: true } },
    { id: "ares-bge-m3", name: "ares-bge-m3", preset: false, info: { is_active: true } },
    { id: "ARES/alan-transcript", name: "ARES/alan-transcript", preset: false, info: { is_active: true } },
    { id: "inactive-model", name: "Inactive", preset: false, info: { is_active: false } },
    {
      id: "gpt-oss-120b",
      name: "ARES/gpt-oss-120b",
      created: 1790000000,
      preset: false,
      info: { is_active: true, meta: { capabilities: { vision: true } } },
    },
    {
      id: "ILAAS/.mistral-medium-latest",
      name: "ILAAS/.mistral-medium-latest",
      created: 1790000001,
      preset: false,
      info: { is_active: true, meta: { capabilities: { vision: false } } },
    },
  ],
};

test("isChatModel filters presets, inactive entries, embeddings, and transcription models", () => {
  const kept = samplePayload.data.filter(isChatModel).map((e) => e.id);
  assert.deepEqual(kept, ["gpt-oss-120b", "ILAAS/.mistral-medium-latest"]);
});

test("toOpenCodeModel maps Alan metadata and vision capability cleanly", () => {
  const visionModel = toOpenCodeModel(samplePayload.data[4]);
  assert.equal(visionModel.id, "gpt-oss-120b");
  assert.equal(visionModel.providerID, "alan");
  assert.equal(visionModel.name, "ARES/gpt-oss-120b");
  assert.deepEqual(visionModel.capabilities.input, ["text", "image"]);
  assert.equal(visionModel.time.released, 1790000000 * 1000);

  const textModel = toOpenCodeModel(samplePayload.data[5]);
  assert.deepEqual(textModel.capabilities.input, ["text"]);
});

test("discoverAlanModels caches live results and falls back to cache when Alan is unreachable", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alan-plugin-test-"));
  try {
    const cachePath = join(dir, "alan-models.json");
    const live = await discoverAlanModels({
      apiKey: "test-key",
      cachePath,
      fetchImpl: async () => ({ ok: true, json: async () => samplePayload }),
    });
    assert.deepEqual(live.map((m) => m.id), ["gpt-oss-120b", "ILAAS/.mistral-medium-latest"]);

    const cached = await discoverAlanModels({
      apiKey: "test-key",
      cachePath,
      fetchImpl: async () => {
        throw new Error("network down");
      },
    });
    assert.deepEqual(cached.map((m) => m.id), ["gpt-oss-120b", "ILAAS/.mistral-medium-latest"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("plugin setup registers Alan integration and provider models via OpenCode v2 transforms", async () => {
  const dir = await mkdtemp(join(tmpdir(), "alan-plugin-setup-"));
  try {
    const cachePath = join(dir, "alan-models.json");
    const plugin = createAlanPlugin({
      env: { ALAN_API_KEY: "secret-key" },
      cachePath,
      fetchImpl: async () => ({ ok: true, json: async () => samplePayload }),
    });

    const integrations = new Map();
    const methods = [];
    const providers = new Map();
    let providerReloads = 0;
    let integrationReloads = 0;

    const ctx = {
      integration: {
        async transform(fn) {
          fn({
            get: (id) => integrations.get(id),
            update: (id, cb) => {
              const cur = integrations.get(id) ?? {};
              cb(cur);
              integrations.set(id, cur);
            },
            method: { update: (entry) => methods.push(entry) },
          });
        },
        async reload() {
          integrationReloads++;
        },
      },
      provider: {
        async transform(fn) {
          fn({
            get: (id) => providers.get(id),
            add: (entry) => providers.set(entry.info.id, entry),
            models: { set: (id, list) => { providers.get(id).models = list; } },
          });
        },
        async reload() {
          providerReloads++;
        },
      },
    };

    await plugin.setup(ctx);
    assert.equal(integrationReloads, 1);
    assert.equal(providerReloads, 1);
    assert.equal(integrations.get("alan")?.name, "Alan");
    assert.deepEqual(methods, [{ integrationID: "alan", method: { type: "env", vars: ["ALAN_API_KEY"] } }]);
    assert.deepEqual(
      providers.get("alan")?.models.map((m) => m.id),
      ["gpt-oss-120b", "ILAAS/.mistral-medium-latest"],
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("plugin setup is a no-op when ALAN_API_KEY is absent", async () => {
  let called = false;
  const plugin = createAlanPlugin({
    env: {},
    fetchImpl: async () => {
      called = true;
      return { ok: true, json: async () => samplePayload };
    },
  });
  await plugin.setup({
    integration: { transform: async () => { called = true; }, reload: async () => {} },
    provider: { transform: async () => { called = true; }, reload: async () => {} },
  });
  assert.equal(called, false);
});
