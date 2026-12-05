import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export const DEFAULT_BASE_URL = "https://alan.univ-grenoble-alpes.fr/api/v1";
const DEFAULT_TIMEOUT_MS = 15000;
const NON_CHAT_RE =
  /(?:^|[/.:_-])(bge|embed|embedding|rerank|transcript|whisper|tts|stt|ocr|moderation)(?:$|[/.:_-])/i;

export function isChatModel(entry) {
  if (!entry || typeof entry.id !== "string" || !entry.id.trim()) return false;
  if (entry.preset === true) return false;
  if (entry.info?.is_active === false) return false;
  if (NON_CHAT_RE.test(entry.id)) return false;
  if (typeof entry.name === "string" && NON_CHAT_RE.test(entry.name)) return false;
  return true;
}

export function toOpenCodeModel(entry) {
  const id = entry.id.trim();
  const vision = entry.info?.meta?.capabilities?.vision === true;
  const released =
    typeof entry.created === "number" && Number.isFinite(entry.created)
      ? Math.trunc(entry.created * 1000)
      : 0;
  return {
    id,
    modelID: id,
    providerID: "alan",
    type: "chat",
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id,
    capabilities: {
      tools: true,
      input: vision ? ["text", "image"] : ["text"],
      output: ["text"],
      temperature: true,
    },
    variants: [],
    time: { released },
    cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
    status: "active",
    enabled: true,
    limit: {
      context: 200000,
      output: 32768,
    },
  };
}

export function defaultCachePath(env = process.env) {
  const base = env.XDG_CACHE_HOME?.trim() || join(homedir(), ".cache");
  return join(base, "opencode", "alan-models.json");
}

export async function readCachedModels(cachePath) {
  try {
    const raw = JSON.parse(await readFile(cachePath, "utf8"));
    if (!Array.isArray(raw?.models)) return [];
    return raw.models.filter((m) => m && typeof m.id === "string" && m.providerID === "alan");
  } catch {
    return [];
  }
}

export async function writeCachedModels(cachePath, models) {
  try {
    await mkdir(dirname(cachePath), { recursive: true, mode: 0o700 });
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, JSON.stringify({ updatedAt: Date.now(), models }, null, 2) + "\n", {
      mode: 0o600,
    });
    await rename(tmp, cachePath);
  } catch {
    // Cache writes are best-effort; discovery must still succeed if cache dir is unwritable.
  }
}

export async function fetchAlanModels({
  baseURL = DEFAULT_BASE_URL,
  apiKey,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  if (!apiKey) return null;
  const url = `${baseURL.replace(/\/+$/, "")}/models`;
  try {
    const res = await fetchImpl(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    const items = Array.isArray(body?.data) ? body.data : [];
    const seen = new Set();
    const models = [];
    for (const item of items) {
      if (!isChatModel(item)) continue;
      const model = toOpenCodeModel(item);
      if (seen.has(model.id)) continue;
      seen.add(model.id);
      models.push(model);
    }
    return models;
  } catch {
    return null;
  }
}

export async function discoverAlanModels({
  baseURL = DEFAULT_BASE_URL,
  apiKey,
  cachePath = defaultCachePath(),
  fetchImpl = fetch,
  timeoutMs = DEFAULT_TIMEOUT_MS,
} = {}) {
  const live = await fetchAlanModels({ baseURL, apiKey, fetchImpl, timeoutMs });
  if (live && live.length > 0) {
    await writeCachedModels(cachePath, live);
    return live;
  }
  return readCachedModels(cachePath);
}

export function createAlanPlugin(deps = {}) {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const cachePath = deps.cachePath ?? defaultCachePath(env);

  return {
    id: "paseo.alan-models",
    async setup(ctx) {
      const apiKey = env.ALAN_API_KEY?.trim();
      if (!apiKey) return;
      const baseURL = (env.ALAN_BASE_URL?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "");

      let models = await discoverAlanModels({ baseURL, apiKey, cachePath, fetchImpl, timeoutMs });
      let registered = false;

      const register = async () => {
        if (registered || !models.length) return;
        registered = true;
        await Promise.all([
          ctx.integration.transform((draft) => {
            if (!draft.get("alan")) {
              draft.update("alan", (current) => {
                current.id = "alan";
                current.name = "Alan";
              });
            }
            draft.method.update({
              integrationID: "alan",
              method: { type: "env", vars: ["ALAN_API_KEY"] },
            });
          }),
          ctx.provider.transform((editor) => {
            if (!models.length) return;
            const existing = editor.get("alan");
            if (!existing) {
              editor.add({
                info: {
                  id: "alan",
                  name: "Alan",
                  activation: "enabled",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: { baseURL, apiKey },
                  headers: { authorization: `Bearer ${apiKey}` },
                  integrationID: "alan",
                },
                models,
              });
            } else {
              editor.models.set("alan", models);
            }
          }),
        ]);
        await ctx.integration.reload();
        await ctx.provider.reload();
      };

      await register();

      if (typeof ctx.event?.subscribe !== "function") return;
      const abort = new AbortController();
      void (async () => {
        try {
          for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
            if (
              event?.type === "config.updated" ||
              event?.type === "credential.updated" ||
              event?.type === "integration.updated"
            ) {
              const refreshed = await discoverAlanModels({
                baseURL,
                apiKey,
                cachePath,
                fetchImpl,
                timeoutMs,
              });
              if (refreshed.length > 0) {
                models = refreshed;
                if (!registered) await register();
                else await ctx.provider.reload();
              }
            }
          }
        } catch {
          // Ignore abort/shutdown errors.
        }
      })();
      return () => abort.abort();
    },
  };
}

export default createAlanPlugin();
