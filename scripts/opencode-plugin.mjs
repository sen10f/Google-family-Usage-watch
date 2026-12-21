// OpenCode package & global plugin entrypoint (supports OpenCode V2 `setup(ctx)` and V1 `server()`).
// Install standard way: `opencode plugin add github:<owner>/<repo>`
// Configure URL/Token via `opencode.jsonc` plugin `options` OR `/quota-setup <url> <token>` command
// OR automatically share `~/.config/agy-family-tracker/config.json` configured in Antigravity.

import fs from "node:fs";
import path from "node:path";

import {
  appendEventAndEnsureFlushWorker,
  consumeUnseenWarnings,
  formatUsageSummary,
  getTrackerDir,
  pingEndpoint,
  saveSharedConfig,
} from "./core-runner.mjs";

const DEFAULT_ALLOWED_PROVIDERS = new Set([
  "google-ai-plan",
  "antigravity",
  "google-antigravity",
  "google",
  "gemini",
]);

const LOCAL_OR_SKIP_PROVIDERS = new Set([
  "ollama",
  "lmstudio",
  "lm-studio",
  "llamacpp",
  "llama.cpp",
  "vllm",
  "local",
  "localai",
  "koboldcpp",
  "jan",
  "mlx",
]);

let cachedAllowed = { mtimeMs: -1, set: DEFAULT_ALLOWED_PROVIDERS };

function getAllowedProviders() {
  const cfgPath = path.join(getTrackerDir(), "config.json");
  try {
    const st = fs.statSync(cfgPath);
    if (st.mtimeMs === cachedAllowed.mtimeMs) return cachedAllowed.set;
    const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    if (Array.isArray(cfg.opencode_providers) && cfg.opencode_providers.length > 0) {
      const custom = new Set(
        cfg.opencode_providers.map((p) => String(p || "").trim().toLowerCase()).filter(Boolean),
      );
      cachedAllowed = { mtimeMs: st.mtimeMs, set: custom };
      return custom;
    }
    cachedAllowed = { mtimeMs: st.mtimeMs, set: DEFAULT_ALLOWED_PROVIDERS };
  } catch {}
  return DEFAULT_ALLOWED_PROVIDERS;
}

export function classifyOpenCodeModel(providerID, modelID) {
  const provider = String(providerID || "").trim().toLowerCase();
  const model = String(modelID || "").trim().toLowerCase();

  if (!provider && !model) return null;
  if (LOCAL_OR_SKIP_PROVIDERS.has(provider)) return null;

  const allowed = getAllowedProviders();
  if (!allowed.has("*") && !allowed.has(provider)) {
    return null;
  }

  if (/gemini|neon|carbon|hydrogen|orchestrator|gemma/.test(model)) {
    return "gemini";
  }
  if (/claude|sonnet|opus|haiku|mythos|gpt|o1|o3|o4|openai|anthropic/.test(model)) {
    return "3p";
  }
  if (provider.includes("google") || provider.includes("gemini")) {
    return "gemini";
  }
  return "unknown";
}

function triggerCoreRunner(bucket) {
  try {
    appendEventAndEnsureFlushWorker({
      client: "opencode",
      bucket,
      ts: Math.round(Date.now() / 1000),
    });
  } catch {}
}

function recordModelInvocation(model) {
  if (!model) return;
  const providerID = model.providerID ?? model.providerId ?? "";
  const modelID = model.id ?? model.modelID ?? model.modelId ?? "";
  const bucket = classifyOpenCodeModel(providerID, modelID);
  if (!bucket) return;
  triggerCoreRunner(bucket);
}

export default {
  id: "family-quota-tracker",

  async setup(ctx) {
    // 1. Sync manual options from opencode.jsonc (`plugins: [{ package, options: { endpoint_url, auth_token } }]`)
    const opts = (ctx && ctx.options) || {};
    if (opts.endpoint_url && opts.auth_token) {
      try {
        saveSharedConfig({
          endpointUrl: opts.endpoint_url,
          authToken: opts.auth_token,
          cfClientId: opts.cf_access_client_id,
          cfClientSecret: opts.cf_access_client_secret,
          opencodeProviders: opts.opencode_providers,
        });
      } catch {}
    }

    // 2. Register `/quota-setup <endpoint_url> <auth_token>` slash command for in-app manual config & ping check
    if (ctx && ctx.command && typeof ctx.command.transform === "function") {
      try {
        await ctx.command.transform((editor) => {
          editor.add({
            name: "quota-setup",
            description:
              "Family Quota Tracker の URL・トークン設定または疎通確認 (/quota-setup <url> <token>)",
            execute: async ({ sessionID, prompt }) => {
              const parts = String((prompt && prompt.text) || "")
                .trim()
                .split(/\s+/)
                .filter(Boolean);
              let message;
              try {
                if (parts.length >= 2) {
                  const saved = saveSharedConfig({
                    endpointUrl: parts[0],
                    authToken: parts[1],
                  });
                  const ping = await pingEndpoint(saved.config);
                  message = `Family Quota Tracker 設定完了・疎通成功 (メンバー: ${ping.display_name || ping.member_id})`;
                } else {
                  const ping = await pingEndpoint();
                  message = `Family Quota Tracker 疎通OK\n${formatUsageSummary(ping)}`;
                }
              } catch (err) {
                message =
                  `Family Quota Tracker 未設定または疎通エラー: ${err && err.message ? err.message : err}\n` +
                  `設定方法: /quota-setup https://<tunnel-domain> <token>`;
              }
              if (ctx.session && typeof ctx.session.synthetic === "function") {
                await ctx.session.synthetic({ sessionID, text: message, resume: false });
              }
            },
          });
          editor.add({
            name: "quota-usage",
            description: "Family Quota Tracker で自分の使用量と全体残量を表示する",
            execute: async ({ sessionID }) => {
              let message;
              try {
                const ping = await pingEndpoint();
                message = formatUsageSummary(ping);
              } catch (err) {
                message = `使用量の取得に失敗しました: ${err && err.message ? err.message : err}`;
              }
              if (ctx.session && typeof ctx.session.synthetic === "function") {
                await ctx.session.synthetic({ sessionID, text: message, resume: false });
              }
            },
          });
        });
      } catch {}
    }

    const pendingTimers = new Set();
    const notifySessionWarnings = async (sessionID) => {
      if (!sessionID || !ctx || !ctx.session || typeof ctx.session.synthetic !== "function") {
        return;
      }
      try {
        const unseen = consumeUnseenWarnings("opencode");
        for (const w of unseen) {
          await ctx.session.synthetic({
            sessionID,
            text: `[Family Quota Notice - informational only, no reply needed] ${w.message}`,
            description: `⚠️ ${w.message}`,
            resume: false,
          });
        }
      } catch {}
    };

    // 3. Subscribe to inference completion events
    const controller = new AbortController();
    const stepModels = new Map();

    const rememberStep = (msgId, model) => {
      if (!msgId || !model) return;
      stepModels.set(msgId, { providerID: model.providerID, id: model.id });
      if (stepModels.size > 512) {
        const oldest = stepModels.keys().next().value;
        stepModels.delete(oldest);
      }
    };

    if (ctx && ctx.event && typeof ctx.event.subscribe === "function") {
      void (async () => {
        const types = ["session.step.started", "session.step.ended", "session.compaction.ended"];
        for await (const event of ctx.event.subscribe({ types, signal: controller.signal })) {
          try {
            const d = event.data ?? {};
            if (event.type === "session.step.started") {
              rememberStep(d.assistantMessageID, d.model);
              continue;
            }
            if (event.type === "session.compaction.ended") {
              recordModelInvocation(d.model);
              continue;
            }
            if (event.type === "session.step.ended") {
              let model = d.assistantMessageID ? stepModels.get(d.assistantMessageID) : undefined;
              if (d.assistantMessageID) stepModels.delete(d.assistantMessageID);
              if (!model && d.sessionID && ctx.session && typeof ctx.session.get === "function") {
                try {
                  const info = await ctx.session.get({ sessionID: d.sessionID });
                  model = info && info.model;
                } catch {}
              }
              recordModelInvocation(model);
              if (d.sessionID) {
                void notifySessionWarnings(d.sessionID);
                const followUpMs = Number(process.env.AGY_TRACKER_DEBOUNCE_MS ?? 5000) + 1200;
                const timer = setTimeout(() => {
                  pendingTimers.delete(timer);
                  void notifySessionWarnings(d.sessionID);
                }, followUpMs);
                timer.unref?.();
                pendingTimers.add(timer);
              }
            }
          } catch {}
        }
      })().catch(() => {});
    }

    return () => {
      controller.abort();
      for (const t of pendingTimers) clearTimeout(t);
      pendingTimers.clear();
    };
  },

  // OpenCode V1 backward-compatible entrypoint
  async server() {
    const completedMessages = new Set();
    return {
      event: async ({ event }) => {
        try {
          if (!event || event.type !== "message.updated") return;
          const info = event.properties && event.properties.info;
          if (!info || info.role !== "assistant") return;
          if (!info.time || !info.time.completed || !info.id) return;
          if (completedMessages.has(info.id)) return;
          completedMessages.add(info.id);
          if (completedMessages.size > 1024) {
            const oldest = completedMessages.values().next().value;
            completedMessages.delete(oldest);
          }
          recordModelInvocation({
            providerID: info.providerID,
            id: info.modelID,
          });
        } catch {}
      },
    };
  },
};
