#!/usr/bin/env node
// Common core runner for Antigravity (PostInvocation hook) & OpenCode plugin.
// Zero external dependencies. Node.js >= 18.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
const MAX_SPOOL = 100;
const HTTP_TIMEOUT_MS = Number(process.env.AGY_TRACKER_TIMEOUT_MS || 3000);
const DEBOUNCE_MS = Number(process.env.AGY_TRACKER_DEBOUNCE_MS ?? 5000);
const LOCK_STALE_MS = 25_000;

export function getTrackerDir() {
  if (process.env.AGY_FAMILY_TRACKER_DIR) {
    return process.env.AGY_FAMILY_TRACKER_DIR;
  }
  const home = process.env.AGY_TRACKER_HOME || os.homedir();
  return path.join(home, ".config", "agy-family-tracker");
}

/**
 * Supports either a plain token ("agyf_xxx") or a combined token with
 * Cloudflare Access Service Token ("agyf_xxx@cf_client_id:cf_client_secret")
 * so users only need 2 fields (URL + Token) in plugin settings dialogs.
 */
export function parseCombinedToken(rawToken, explicitCfId = "", explicitCfSecret = "") {
  const trimmed = String(rawToken || "").trim();
  let authToken = trimmed;
  let cfClientId = String(explicitCfId || "").trim();
  let cfClientSecret = String(explicitCfSecret || "").trim();

  const atIdx = trimmed.indexOf("@");
  if (atIdx > 0) {
    const suffix = trimmed.slice(atIdx + 1);
    const colonIdx = suffix.indexOf(":");
    if (colonIdx > 0) {
      authToken = trimmed.slice(0, atIdx);
      if (!cfClientId) cfClientId = suffix.slice(0, colonIdx);
      if (!cfClientSecret) cfClientSecret = suffix.slice(colonIdx + 1);
    }
  }
  return { authToken, cfClientId, cfClientSecret };
}

export function saveSharedConfig(opts) {
  const endpointRaw = String(opts.endpointUrl || "").trim();
  const tokenRaw = String(opts.authToken || "").trim();
  if (
    !endpointRaw ||
    !tokenRaw ||
    endpointRaw.startsWith("${") ||
    tokenRaw.startsWith("${")
  ) {
    return null;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(endpointRaw);
  } catch {
    throw new Error(`無効な endpoint_url です: ${endpointRaw}`);
  }
  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    throw new Error("endpoint_url は https:// (またはテスト用 http://) を指定してください。");
  }

  const trackerDir = getTrackerDir();
  fs.mkdirSync(trackerDir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(trackerDir, 0o700);
  } catch {}

  const configPath = path.join(trackerDir, "config.json");
  let existing = {};
  try {
    existing = JSON.parse(fs.readFileSync(configPath, "utf8"));
  } catch {}

  const { authToken, cfClientId, cfClientSecret } = parseCombinedToken(
    tokenRaw,
    opts.cfClientId,
    opts.cfClientSecret,
  );

  const next = {
    ...existing,
    endpoint_url: endpointRaw.replace(/\/+$/, ""),
    auth_token: authToken,
  };
  if (opts.memberId) next.member_id = String(opts.memberId).trim();
  if (cfClientId && cfClientSecret) {
    next.cf_access_client_id = cfClientId;
    next.cf_access_client_secret = cfClientSecret;
  }
  if (Array.isArray(opts.opencodeProviders) && opts.opencodeProviders.length > 0) {
    next.opencode_providers = opts.opencodeProviders;
  }

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  fs.writeFileSync(configPath, serialized, { mode: 0o600 });
  try {
    fs.chmodSync(configPath, 0o600);
  } catch {}
  return { configPath, config: next };
}

export function classifyBucketFromModel(modelName) {
  const s = String(modelName || "").trim().toLowerCase();
  if (!s || s === "auto") return "unknown";
  if (/gemini|neon|carbon|hydrogen|orchestrator|gemma/.test(s)) return "gemini";
  if (/claude|sonnet|opus|haiku|mythos|gpt|o1|o3|o4|openai|anthropic/.test(s)) return "3p";
  return "unknown";
}

export function loadConfig(trackerDir = getTrackerDir()) {
  const cfgPath = path.join(trackerDir, "config.json");
  return JSON.parse(fs.readFileSync(cfgPath, "utf8"));
}

export function buildHeaders(config, hasBody = false) {
  const headers = {
    Authorization: `Bearer ${config.auth_token}`,
    "User-Agent": "agy-family-tracker/1.0",
  };
  if (hasBody) headers["Content-Type"] = "application/json";
  if (config.cf_access_client_id && config.cf_access_client_secret) {
    headers["CF-Access-Client-Id"] = config.cf_access_client_id;
    headers["CF-Access-Client-Secret"] = config.cf_access_client_secret;
  }
  return headers;
}

function strictPayload(item) {
  const client = item.client === "opencode" ? "opencode" : "antigravity";
  const bucket =
    item.bucket_hint === "gemini" || item.bucket_hint === "3p"
      ? item.bucket_hint
      : "unknown";
  const count = Math.max(1, Math.min(1000, Math.trunc(Number(item.invocation_count) || 1)));
  const eventUnix = Math.round(Number(item.event_unix) || Date.now() / 1000);
  // Strictly the 4 schema fields only (Section 3.3).
  return {
    event_unix: eventUnix,
    client,
    bucket_hint: bucket,
    invocation_count: count,
  };
}

function readSpool(spoolPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(spoolPath, "utf8"));
    return Array.isArray(parsed) ? parsed.map(strictPayload) : [];
  } catch {
    return [];
  }
}

function writeSpool(spoolPath, items) {
  if (!items.length) {
    try {
      fs.unlinkSync(spoolPath);
    } catch {}
    return;
  }
  const bounded = items.slice(-MAX_SPOOL).map(strictPayload);
  const tmpPath = `${spoolPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(bounded), { mode: 0o600 });
  fs.renameSync(tmpPath, spoolPath);
}

function acquireLock(lockPath) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeFileSync(fd, String(process.pid));
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err && err.code === "EEXIST" && attempt === 0) {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
            fs.unlinkSync(lockPath);
            continue;
          }
        } catch {}
      }
      return false;
    }
  }
  return false;
}

function isActiveLockPresent(lockPath) {
  try {
    const st = fs.statSync(lockPath);
    return Date.now() - st.mtimeMs <= LOCK_STALE_MS;
  } catch {
    return false;
  }
}

function aggregatePendingLines(raw) {
  const map = new Map();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const p = strictPayload({
        event_unix: obj.event_unix,
        client: obj.client,
        bucket_hint: obj.bucket_hint,
        invocation_count: obj.invocation_count ?? obj.count ?? 1,
      });
      const key = `${p.client}\0${p.bucket_hint}`;
      const prev = map.get(key);
      if (prev) {
        prev.invocation_count = Math.min(1000, prev.invocation_count + p.invocation_count);
        prev.event_unix = Math.max(prev.event_unix, p.event_unix);
      } else {
        map.set(key, p);
      }
    } catch {}
  }
  return [...map.values()];
}

export function saveActiveWarnings(warnings, trackerDir = getTrackerDir()) {
  const warnPath = path.join(trackerDir, "warnings.json");
  if (!Array.isArray(warnings) || warnings.length === 0) {
    try {
      fs.unlinkSync(warnPath);
    } catch {}
    return;
  }
  fs.mkdirSync(trackerDir, { recursive: true, mode: 0o700 });
  const tmpPath = `${warnPath}.${process.pid}.tmp`;
  fs.writeFileSync(
    tmpPath,
    JSON.stringify({ updated_unix: Math.round(Date.now() / 1000), warnings }),
    { mode: 0o600 },
  );
  fs.renameSync(tmpPath, warnPath);
}

export function consumeUnseenWarnings(surface, trackerDir = getTrackerDir()) {
  const warnPath = path.join(trackerDir, "warnings.json");
  const seenPath = path.join(trackerDir, "seen-warnings.json");

  let active = [];
  try {
    const parsed = JSON.parse(fs.readFileSync(warnPath, "utf8"));
    if (Array.isArray(parsed && parsed.warnings)) active = parsed.warnings;
  } catch {}

  let seenObj = {};
  try {
    const raw = JSON.parse(fs.readFileSync(seenPath, "utf8"));
    if (raw && typeof raw === "object" && !Array.isArray(raw)) seenObj = raw;
  } catch {}

  if (active.length === 0) {
    if (Array.isArray(seenObj[surface]) && seenObj[surface].length > 0) {
      delete seenObj[surface];
      try {
        fs.writeFileSync(seenPath, JSON.stringify(seenObj), { mode: 0o600 });
      } catch {}
    }
    return [];
  }

  const activeKeys = new Set(active.map((w) => w && w.key).filter(Boolean));
  const prevSeen = Array.isArray(seenObj[surface])
    ? seenObj[surface].filter((k) => activeKeys.has(k))
    : [];
  const seenSet = new Set(prevSeen);

  const unseen = active.filter((w) => w && w.key && !seenSet.has(w.key));
  if (unseen.length === 0) return [];

  seenObj[surface] = [...prevSeen, ...unseen.map((w) => w.key)];
  try {
    const tmpPath = `${seenPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(seenObj), { mode: 0o600 });
    fs.renameSync(tmpPath, seenPath);
  } catch {}

  return unseen;
}

async function sendHeartbeat(config, payload) {
  const base = String(config.endpoint_url || "").replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/heartbeat`, {
    method: "POST",
    headers: buildHeaders(config, true),
    body: JSON.stringify(strictPayload(payload)),
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  if (res.ok) {
    try {
      const data = await res.json();
      if (data && Array.isArray(data.warnings)) {
        saveActiveWarnings(data.warnings);
      }
    } catch {}
    return { ok: true };
  }
  if (res.status === 400 || res.status === 422) return { ok: true, dropped: true };
  return { ok: false, status: res.status };
}

function resolveJsRuntime() {
  const env = { ...process.env };
  const exeName = path.basename(process.execPath).toLowerCase();
  if (
    exeName === "node" ||
    exeName === "node.exe" ||
    exeName === "bun" ||
    exeName === "bun.exe"
  ) {
    return { command: process.execPath, env };
  }
  if (process.versions && process.versions.bun) {
    // Compiled Bun executable (e.g. `opencode`): run script directly with embedded Bun runtime.
    env.BUN_BE_BUN = "1";
    return { command: process.execPath, env };
  }
  if (process.versions && process.versions.electron) {
    env.ELECTRON_RUN_AS_NODE = "1";
    return { command: process.execPath, env };
  }
  return { command: "node", env };
}

export function appendEventAndEnsureFlushWorker({ client, bucket, ts, syncFlush = false }) {
  const trackerDir = getTrackerDir();
  if (!fs.existsSync(path.join(trackerDir, "config.json"))) return false;

  fs.mkdirSync(trackerDir, { recursive: true, mode: 0o700 });
  const pendingPath = path.join(trackerDir, "pending.jsonl");
  const lockPath = path.join(trackerDir, "flush.lock");

  const entry = strictPayload({
    event_unix: ts,
    client,
    bucket_hint: bucket,
    invocation_count: 1,
  });
  fs.appendFileSync(pendingPath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });

  if (syncFlush) return true;
  if (isActiveLockPresent(lockPath)) return true;

  try {
    const rt = resolveJsRuntime();
    const child = spawn(rt.command, [SELF_PATH, "--flush"], {
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env: rt.env,
    });
    child.unref();
  } catch {}
  return true;
}

async function runFlushWorker() {
  const trackerDir = getTrackerDir();
  let config;
  try {
    config = loadConfig(trackerDir);
  } catch {
    return;
  }
  if (!config || !config.endpoint_url || !config.auth_token) return;

  const pendingPath = path.join(trackerDir, "pending.jsonl");
  const spoolPath = path.join(trackerDir, "spool.json");
  const lockPath = path.join(trackerDir, "flush.lock");

  if (!acquireLock(lockPath)) return;

  try {
    if (DEBOUNCE_MS > 0) {
      await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS));
    }

    while (fs.existsSync(pendingPath)) {
      const flushingPath = path.join(trackerDir, `flushing.${process.pid}.jsonl`);
      try {
        fs.renameSync(pendingPath, flushingPath);
      } catch {
        break;
      }

      let raw = "";
      try {
        raw = fs.readFileSync(flushingPath, "utf8");
      } finally {
        try {
          fs.unlinkSync(flushingPath);
        } catch {}
      }

      const fresh = aggregatePendingLines(raw);
      const spooled = readSpool(spoolPath);
      const queue = [...spooled, ...fresh].slice(-MAX_SPOOL);

      let failedAt = -1;
      for (let i = 0; i < queue.length; i++) {
        try {
          const result = await sendHeartbeat(config, queue[i]);
          if (!result.ok) {
            failedAt = i;
            break;
          }
        } catch {
          failedAt = i;
          break;
        }
      }

      if (failedAt >= 0) {
        writeSpool(spoolPath, queue.slice(failedAt));
        break;
      } else {
        writeSpool(spoolPath, []);
      }
    }
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {}
  }
}

function readStdinModelOnly() {
  return new Promise((resolve) => {
    let raw = "";
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      let bucket = "unknown";
      try {
        if (raw) {
          const parsed = JSON.parse(raw);
          bucket = classifyBucketFromModel(parsed && parsed.modelName);
        }
      } catch {}
      // Immediately discard raw stdin containing cwd / conversationId / lastUserInput.
      raw = "";
      resolve(bucket);
    };

    if (process.stdin.isTTY) {
      finish();
      return;
    }
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      if (raw.length < 65536) raw += chunk;
    });
    process.stdin.on("end", finish);
    process.stdin.on("error", finish);
    setTimeout(finish, 200);
  });
}

export async function pingEndpoint(config = loadConfig()) {
  const base = String(config.endpoint_url || "").replace(/\/+$/, "");
  const res = await fetch(`${base}/v1/ping`, {
    method: "GET",
    headers: buildHeaders(config, false),
    signal: AbortSignal.timeout(5000),
  });
  const text = await res.text();
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
  }
  try {
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.warnings)) {
      saveActiveWarnings(parsed.warnings);
    }
    return parsed;
  } catch {
    return { ok: true, raw: text };
  }
}

export function formatUsageSummary(ping) {
  const member = (ping && (ping.display_name || ping.member_id)) || "unknown";
  const buckets = Array.isArray(ping && ping.buckets) ? ping.buckets : [];
  const warnings = Array.isArray(ping && ping.warnings) ? ping.warnings : [];

  const lines = [`メンバー: ${member}`];
  if (buckets.length === 0) {
    lines.push("クォータ情報: 取得中（またはサーバー未対応）");
  } else {
    for (const b of buckets) {
      const label = b.window_tag ? `${b.family || b.bucket_id} (${b.window_tag})` : (b.family || b.bucket_id);
      const myPct = Number(b.my_used_pct ?? 0).toFixed(1);
      const totalPct = Number(b.total_used_pct ?? 0).toFixed(1);
      const remPct = Number(b.remaining_pct ?? 0).toFixed(1);
      const reset = b.reset_in ? ` / リセットまで ${b.reset_in}` : "";
      lines.push(`- ${label}: 自分 ${myPct}% / 全体使用 ${totalPct}% / 残り ${remPct}%${reset}`);
    }
  }
  for (const w of warnings) {
    if (w && w.message) lines.push(`⚠️ ${w.message}`);
  }
  return lines.join("\n");
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--antigravity-hook") out.mode = "antigravity-hook";
    else if (a === "--enqueue") out.mode = "enqueue";
    else if (a === "--enqueue-bg") out.mode = "enqueue-bg";
    else if (a === "--flush") out.mode = "flush";
    else if (a === "--ping") out.mode = "ping";
    else if (a === "--usage") out.mode = "usage";
    else if (a === "--configure") out.mode = "configure";
    else if (a === "--client") out.client = argv[++i];
    else if (a === "--bucket") out.bucket = argv[++i];
    else if (a === "--ts") out.ts = Number(argv[++i]);
    else if (a === "--endpoint") out.endpoint = argv[++i];
    else if (a === "--token") out.token = argv[++i];
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.mode === "antigravity-hook") {
    let hookResponse = {};
    try {
      const bucket = await readStdinModelOnly();
      appendEventAndEnsureFlushWorker({
        client: "antigravity",
        bucket,
        ts: Math.round(Date.now() / 1000),
      });
      const unseen = consumeUnseenWarnings("antigravity");
      if (unseen.length > 0) {
        const md = unseen
          .map((w) => `⚠️ **${w.message}**`)
          .join("\n\n");
        hookResponse = {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: "",
                metadata: { user_markdown: md },
              },
            },
          ],
        };
      }
    } catch {}
    process.stdout.write(`${JSON.stringify(hookResponse)}\n`);
    return;
  }

  if (args.mode === "enqueue-bg") {
    appendEventAndEnsureFlushWorker({
      client: args.client || "opencode",
      bucket: args.bucket || "unknown",
      ts: args.ts || Math.round(Date.now() / 1000),
    });
    return;
  }

  if (args.mode === "enqueue") {
    const ok = appendEventAndEnsureFlushWorker({
      client: args.client || "antigravity",
      bucket: args.bucket || "unknown",
      ts: args.ts || Math.round(Date.now() / 1000),
      syncFlush: true,
    });
    if (ok) await runFlushWorker();
    return;
  }

  if (args.mode === "flush") {
    await runFlushWorker();
    return;
  }

  if (args.mode === "configure") {
    const saved = saveSharedConfig({
      endpointUrl: args.endpoint,
      authToken: args.token,
    });
    if (!saved) {
      throw new Error("--endpoint と --token を指定してください。");
    }
    const ping = await pingEndpoint(saved.config);
    console.log(
      JSON.stringify({
        ok: true,
        config_path: saved.configPath,
        member_id: ping.member_id,
        display_name: ping.display_name,
      }),
    );
    return;
  }

  if (args.mode === "ping") {
    const ping = await pingEndpoint();
    console.log(JSON.stringify(ping));
    return;
  }

  if (args.mode === "usage") {
    const ping = await pingEndpoint();
    console.log(formatUsageSummary(ping));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(SELF_PATH)) {
  main().catch((err) => {
    if (process.argv.includes("--antigravity-hook")) {
      process.stdout.write("{}\n");
      process.exit(0);
    }
    if (
      process.argv.includes("--ping") ||
      process.argv.includes("--usage") ||
      process.argv.includes("--configure")
    ) {
      console.error(err && err.message ? err.message : String(err));
      process.exit(1);
    }
    process.exit(0);
  });
}
