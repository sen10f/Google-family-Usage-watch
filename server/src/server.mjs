import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { processQuotaPoll } from "./attribution.mjs";
import { openDatabase } from "./db.mjs";
import { syncDiscordDashboard } from "./discord.mjs";
import { fetchQuotaFromAgyCli } from "./quota-poller.mjs";

const ALLOWED_KEYS = new Set(["event_unix", "client", "bucket_hint", "invocation_count"]);
const ALLOWED_CLIENTS = new Set(["antigravity", "opencode"]);
const ALLOWED_BUCKETS = new Set(["gemini", "3p", "unknown"]);
const MAX_BODY_BYTES = 4096;

const WEEKLY_LABELS = {
  "gemini-weekly": "Gemini Weekly",
  "3p-weekly": "Claude / GPT Weekly",
};

const BUCKET_META = {
  "gemini-5h": { family: "Gemini", windowTag: "5h" },
  "gemini-weekly": { family: "Gemini", windowTag: "7d" },
  "3p-5h": { family: "Claude / GPT", windowTag: "5h" },
  "3p-weekly": { family: "Claude / GPT", windowTag: "7d" },
};

const BUCKET_ORDER = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];

function windowStartForSnapshot(snap, nowUnix) {
  const isWeekly =
    snap.window === "weekly" || String(snap.bucket_id || "").endsWith("-weekly");
  const spanSec = isWeekly ? 7 * 86400 : 5 * 3600;
  if (snap.reset_time) {
    const resetSec = Math.round(Date.parse(String(snap.reset_time)) / 1000);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      return Math.min(nowUnix, resetSec - spanSec);
    }
  }
  return nowUnix - spanSec;
}

function formatCompactCountdown(resetIso, nowUnix) {
  if (!resetIso) return "";
  const resetSec = Math.round(Date.parse(String(resetIso)) / 1000);
  if (!Number.isFinite(resetSec)) return "";
  const diff = Math.max(0, resetSec - nowUnix);
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  if (days > 0) return `${days}d ${String(hours).padStart(2, "0")}h`;
  if (hours > 0) return `${hours}h ${String(mins).padStart(2, "0")}m`;
  return `${mins}m`;
}

export function collectMemberUsageBuckets(
  store,
  memberId,
  nowUnix = Math.round(Date.now() / 1000),
) {
  const snapshots = store.getAllLatestSnapshots();
  const snapMap = new Map(snapshots.map((s) => [s.bucket_id, s]));
  const ordered = [
    ...BUCKET_ORDER.map((id) => snapMap.get(id)).filter(Boolean),
    ...snapshots.filter((s) => !BUCKET_ORDER.includes(s.bucket_id)),
  ];

  return ordered.map((s) => {
    const remFrac = Math.max(0, Math.min(1, Number(s.remaining_fraction) || 0));
    const remPct = remFrac * 100;
    const totalUsedPct = Math.max(0, Math.min(100, 100 - remPct));

    const since = windowStartForSnapshot(s, nowUnix);
    const rows = store.getConsumptionForBucketSince(s.bucket_id, since);

    let rawUserSum = 0;
    let rawMember = 0;
    for (const r of rows) {
      const d = Math.max(0, Number(r.total_delta_pct) || 0);
      if (d <= 0 || r.member_id === "unattributed") continue;
      rawUserSum += d;
      if (r.member_id === memberId) rawMember += d;
    }

    const scale = rawUserSum > totalUsedPct && rawUserSum > 0 ? totalUsedPct / rawUserSum : 1;
    const myUsedPct = rawMember * scale;
    const meta = BUCKET_META[s.bucket_id] || {
      family: s.bucket_id,
      windowTag: s.window || "",
    };

    return {
      bucket_id: s.bucket_id,
      family: meta.family,
      window: s.window || "",
      window_tag: meta.windowTag,
      my_used_pct: Number(myUsedPct.toFixed(1)),
      total_used_pct: Number(totalUsedPct.toFixed(1)),
      remaining_pct: Number(remPct.toFixed(1)),
      reset_time: s.reset_time || "",
      reset_in: formatCompactCountdown(s.reset_time, nowUnix),
    };
  });
}

function weeklyWindowStart(snap, nowUnix) {
  const spanSec = 7 * 86400;
  if (snap.reset_time) {
    const resetSec = Math.round(Date.parse(String(snap.reset_time)) / 1000);
    if (Number.isFinite(resetSec) && resetSec > 0) {
      return Math.min(nowUnix, resetSec - spanSec);
    }
  }
  return nowUnix - spanSec;
}

export function evaluateMemberWeeklyWarnings(
  store,
  config,
  memberId,
  nowUnix = Math.round(Date.now() / 1000),
) {
  const warnPct = Number(config.weekly_member_warn_pct ?? 25);
  if (!(warnPct > 0) || !memberId) return [];

  const snapshots = store.getAllLatestSnapshots();
  const warnings = [];

  for (const s of snapshots) {
    const isWeekly =
      s.window === "weekly" || String(s.bucket_id || "").endsWith("-weekly");
    if (!isWeekly) continue;

    const remFrac = Math.max(0, Math.min(1, Number(s.remaining_fraction) || 0));
    const remPct = remFrac * 100;
    const totalUsedPct = Math.max(0, Math.min(100, 100 - remPct));

    const since = weeklyWindowStart(s, nowUnix);
    const rows = store.getConsumptionForBucketSince(s.bucket_id, since);

    let rawUserSum = 0;
    let rawMember = 0;
    for (const r of rows) {
      const d = Math.max(0, Number(r.total_delta_pct) || 0);
      if (d <= 0 || r.member_id === "unattributed") continue;
      rawUserSum += d;
      if (r.member_id === memberId) rawMember += d;
    }

    const scale = rawUserSum > totalUsedPct && rawUserSum > 0 ? totalUsedPct / rawUserSum : 1;
    const memberUsedPct = rawMember * scale;
    if (memberUsedPct < warnPct) continue;

    const tier = Math.floor(memberUsedPct / warnPct) * warnPct;
    const label = WEEKLY_LABELS[s.bucket_id] || s.bucket_id;
    warnings.push({
      key: `${s.bucket_id}:${s.reset_time || "current"}:${tier}`,
      bucket_id: s.bucket_id,
      label,
      member_used_pct: Number(memberUsedPct.toFixed(1)),
      threshold_pct: warnPct,
      remaining_pct: Number(remPct.toFixed(1)),
      reset_time: s.reset_time || "",
      message: `週間クォータ警告: ${label} の全体枠のうち ${memberUsedPct.toFixed(1)}% を消費しました (目安 ${warnPct}% 超過 / 全体残り ${remPct.toFixed(1)}%)`,
    });
  }

  return warnings;
}

function sha256(str) {
  return crypto.createHash("sha256").update(String(str), "utf8").digest();
}

function buildTokenRegistry(membersObj) {
  const entries = [];
  for (const [token, info] of Object.entries(membersObj || {})) {
    if (!token || token.startsWith("REPLACE_WITH_") || !info || !info.member_id) continue;
    entries.push({
      digest: sha256(token),
      member_id: String(info.member_id),
      display_name: String(info.display_name || info.member_id),
    });
  }
  return entries;
}

function authenticateBearer(authHeader, registry) {
  if (typeof authHeader !== "string" || !authHeader.startsWith("Bearer ")) {
    return null;
  }
  const token = authHeader.slice(7).trim();
  if (!token) return null;
  const candidate = sha256(token);
  let matched = null;
  for (const entry of registry) {
    if (crypto.timingSafeEqual(candidate, entry.digest)) {
      matched = entry;
    }
  }
  return matched;
}

export function validateHeartbeatPayload(rawBody, nowUnix = Math.round(Date.now() / 1000)) {
  if (!rawBody || typeof rawBody !== "object" || Array.isArray(rawBody)) {
    return { ok: false, reason: "Payload must be a JSON object" };
  }

  const keys = Object.getOwnPropertyNames(rawBody);
  if (keys.length !== ALLOWED_KEYS.size) {
    return { ok: false, reason: "Payload must contain exact required fields only" };
  }
  for (const k of keys) {
    if (!ALLOWED_KEYS.has(k)) {
      return { ok: false, reason: `Unknown field rejected: ${k}` };
    }
  }

  const { event_unix, client, bucket_hint, invocation_count } = rawBody;

  if (!Number.isInteger(event_unix)) {
    return { ok: false, reason: "event_unix must be an integer UNIX second" };
  }
  // Allow up to 30 days offline spooling and up to 5 minutes clock skew.
  if (event_unix < nowUnix - 30 * 86400 || event_unix > nowUnix + 300) {
    return { ok: false, reason: "event_unix out of acceptable range" };
  }
  if (!ALLOWED_CLIENTS.has(client)) {
    return { ok: false, reason: "client must be 'antigravity' or 'opencode'" };
  }
  if (!ALLOWED_BUCKETS.has(bucket_hint)) {
    return { ok: false, reason: "bucket_hint must be 'gemini', '3p', or 'unknown'" };
  }
  if (!Number.isInteger(invocation_count) || invocation_count < 1 || invocation_count > 1000) {
    return { ok: false, reason: "invocation_count must be an integer between 1 and 1000" };
  }

  return {
    ok: true,
    value: {
      event_unix,
      client,
      bucket_hint,
      invocation_count,
    },
  };
}

function readBodyLimited(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let done = false;

    req.on("data", (chunk) => {
      if (done) return;
      total += chunk.length;
      if (total > maxBytes) {
        done = true;
        reject(Object.assign(new Error("Payload Too Large"), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
  });
}

function sendJson(res, statusCode, body) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

export function createTrackerServer(config, deps = {}) {
  const store = deps.store || openDatabase(config.db_path || "./data/tracker.sqlite");
  const ownsStore = !deps.store;
  const quotaFetcher =
    deps.quotaFetcher || (() => fetchQuotaFromAgyCli(config.agy_bin || "agy"));
  const fetchImpl = deps.fetchImpl || fetch;
  const configFilePath = deps.configFilePath ? path.resolve(deps.configFilePath) : null;

  let activeConfig = config;
  let registry = buildTokenRegistry(activeConfig.members);
  let lastConfigMtimeMs = -1;
  if (configFilePath) {
    try {
      lastConfigMtimeMs = fs.statSync(configFilePath).mtimeMs;
    } catch {}
  }

  function refreshConfigIfChanged() {
    if (!configFilePath) return;
    try {
      const st = fs.statSync(configFilePath);
      if (st.mtimeMs === lastConfigMtimeMs) return;
      const reloaded = loadServerConfig(configFilePath);
      activeConfig = reloaded;
      registry = buildTokenRegistry(activeConfig.members);
      lastConfigMtimeMs = st.mtimeMs;
    } catch {}
  }

  const rateBuckets = new Map();

  function checkRateLimit(key) {
    const rateLimitPerMin = Number(activeConfig.rate_limit_per_min || 60);
    const nowMin = Math.floor(Date.now() / 60_000);
    // Prune old minute buckets occasionally
    if (rateBuckets.size > 512) {
      for (const [k, v] of rateBuckets) {
        if (v.minute !== nowMin) rateBuckets.delete(k);
      }
    }
    const entry = rateBuckets.get(key);
    if (!entry || entry.minute !== nowMin) {
      rateBuckets.set(key, { minute: nowMin, count: 1 });
      return true;
    }
    if (entry.count >= rateLimitPerMin) return false;
    entry.count += 1;
    return true;
  }

  let pollInFlight = null;
  let lastPollMs = 0;
  let scheduledTimer = null;

  async function runPollOnce() {
    if (pollInFlight) return pollInFlight;
    pollInFlight = (async () => {
      try {
        refreshConfigIfChanged();
        const buckets = await quotaFetcher();
        lastPollMs = Date.now();
        const result = processQuotaPoll(store, buckets, {
          attributionGraceSec: Number(activeConfig.attribution_grace_sec ?? 90),
          opencodePoolMode: activeConfig.opencode_pool_mode || "shared",
        });
        await syncDiscordDashboard(store, activeConfig, { fetchImpl });
        return result;
      } finally {
        pollInFlight = null;
      }
    })();
    return pollInFlight;
  }

  function schedulePostHeartbeatPoll() {
    const delayMs = Number(activeConfig.post_heartbeat_poll_delay_ms ?? 4000);
    if (delayMs <= 0 || scheduledTimer) return;
    const minGapMs = 10_000;
    const waitMs = Math.max(delayMs, minGapMs - (Date.now() - lastPollMs));
    scheduledTimer = setTimeout(() => {
      scheduledTimer = null;
      runPollOnce().catch((err) => {
        console.error("[poll error]", err && err.message ? err.message : err);
      });
    }, waitMs);
    scheduledTimer.unref?.();
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", "http://localhost");

      // Section 3.1: Strictly expose ONLY GET /v1/ping and POST /v1/heartbeat.
      const isPing = req.method === "GET" && url.pathname === "/v1/ping";
      const isHeartbeat = req.method === "POST" && url.pathname === "/v1/heartbeat";
      if (!isPing && !isHeartbeat) {
        sendJson(res, 404, { error: "not_found" });
        return;
      }

      refreshConfigIfChanged();

      // Section 3.2: Optional defense-in-depth Cloudflare Access header verification.
      if (activeConfig.require_cf_access_headers) {
        const jwtAssertion = req.headers["cf-access-jwt-assertion"];
        const clientId = req.headers["cf-access-client-id"];
        const expectedId = activeConfig.expected_cf_access_client_id;
        const validClientId = expectedId ? clientId === expectedId : Boolean(clientId);
        if (!jwtAssertion && !validClientId) {
          sendJson(res, 403, { error: "cf_access_required" });
          return;
        }
      }

      const ipKey = String(
        req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "unknown",
      );
      if (!checkRateLimit(`ip:${ipKey}`)) {
        sendJson(res, 429, { error: "rate_limited" });
        return;
      }

      // Section 3.2: Member Bearer Token authentication (prevents member_id spoofing).
      const member = authenticateBearer(req.headers.authorization, registry);
      if (!member) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (!checkRateLimit(`member:${member.member_id}`)) {
        sendJson(res, 429, { error: "rate_limited" });
        return;
      }

      if (isPing) {
        const nowUnix = Math.round(Date.now() / 1000);
        const warnings = evaluateMemberWeeklyWarnings(
          store,
          activeConfig,
          member.member_id,
          nowUnix,
        );
        const buckets = collectMemberUsageBuckets(store, member.member_id, nowUnix);
        sendJson(res, 200, {
          ok: true,
          member_id: member.member_id,
          display_name: member.display_name,
          server_unix: nowUnix,
          buckets,
          warnings,
        });
        return;
      }

      // POST /v1/heartbeat
      let rawText;
      try {
        rawText = await readBodyLimited(req, MAX_BODY_BYTES);
      } catch (err) {
        if (err && err.statusCode === 413) {
          sendJson(res, 413, { error: "payload_too_large" });
          return;
        }
        sendJson(res, 400, { error: "bad_request" });
        return;
      }

      let parsed;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        sendJson(res, 400, { error: "invalid_json" });
        return;
      }

      const nowUnix = Math.round(Date.now() / 1000);
      const checked = validateHeartbeatPayload(parsed, nowUnix);
      if (!checked.ok) {
        sendJson(res, 400, { error: "invalid_schema", detail: checked.reason });
        return;
      }

      store.insertHeartbeat({
        received_unix: nowUnix,
        event_unix: checked.value.event_unix,
        member_id: member.member_id,
        client: checked.value.client,
        bucket_hint: checked.value.bucket_hint,
        invocation_count: checked.value.invocation_count,
      });

      const warnings = evaluateMemberWeeklyWarnings(
        store,
        activeConfig,
        member.member_id,
        nowUnix,
      );

      schedulePostHeartbeatPoll();
      sendJson(res, 202, { ok: true, warnings });
    } catch (err) {
      console.error("[server error]", err);
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" });
      }
    }
  });

  let intervalTimer = null;
  const pollIntervalSec = Number(config.poll_interval_sec ?? 60);
  if (pollIntervalSec > 0 && !deps.disableBackgroundTimer) {
    intervalTimer = setInterval(() => {
      runPollOnce().catch((err) => {
        console.error("[periodic poll error]", err && err.message ? err.message : err);
      });
    }, pollIntervalSec * 1000);
    intervalTimer.unref?.();
  }

  async function shutdown() {
    if (intervalTimer) clearInterval(intervalTimer);
    if (scheduledTimer) clearTimeout(scheduledTimer);
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(() => resolve()));
    if (ownsStore) store.close();
  }

  return {
    server,
    store,
    runPollOnce,
    shutdown,
  };
}

function loadServerConfig(configPath) {
  const resolved = path.resolve(configPath);
  const raw = JSON.parse(fs.readFileSync(resolved, "utf8"));
  const baseDir = path.dirname(resolved);
  if (raw.db_path && raw.db_path !== ":memory:" && !path.isAbsolute(raw.db_path)) {
    raw.db_path = path.resolve(baseDir, raw.db_path);
  }
  return raw;
}

async function main() {
  const thisDir = path.dirname(fileURLToPath(import.meta.url));
  const defaultCfgPath = path.resolve(thisDir, "..", "config.json");
  const cfgPath = process.env.AGY_SERVER_CONFIG || process.argv[2] || defaultCfgPath;

  if (!fs.existsSync(cfgPath)) {
    console.error(
      `設定ファイルが見つかりません: ${cfgPath}\n` +
        `config.example.json を config.json にコピーし、npm run members でメンバーを追加してください。`,
    );
    process.exit(1);
  }

  const config = loadServerConfig(cfgPath);
  const host = config.host || "127.0.0.1";
  const port = Number(config.port || 8787);
  const app = createTrackerServer(config, { configFilePath: cfgPath });

  await new Promise((resolve, reject) => {
    app.server.once("error", reject);
    app.server.listen(port, host, resolve);
  });

  console.log(`agy-family-tracker server listening on http://${host}:${port}`);

  // Run initial baseline quota snapshot on startup
  app.runPollOnce().catch((err) => {
    console.warn(`[initial poll skipped] ${err && err.message ? err.message : err}`);
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      app.shutdown().finally(() => process.exit(0));
    });
  }
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
