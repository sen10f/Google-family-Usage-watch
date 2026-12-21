import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { parseCombinedToken } from "../scripts/core-runner.mjs";
import opencodePlugin, { classifyOpenCodeModel } from "../scripts/opencode-plugin.mjs";
import { mergeHooksJson, provision, uninstallAll } from "../scripts/provision.mjs";
import { openDatabase } from "../server/src/db.mjs";
import { parseAgyUsageJson } from "../server/src/quota-poller.mjs";
import { createTrackerServer } from "../server/src/server.mjs";

const execFileAsync = promisify(execFile);
const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RUNNER_SRC = path.join(ROOT_DIR, "scripts", "core-runner.mjs");
const MCP_CONFIG_SRC = path.join(ROOT_DIR, "scripts", "mcp-config.mjs");

function listenEphemeral(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("1. Antigravity official `agy plugin validate --strict` & native MCP variable dialog sync", async () => {
  // 1a. Validate repository root directly with real `agy plugin validate --strict --json` if `agy` is available
  const agyBin = path.join(os.homedir(), ".local", "bin", "agy");
  if (fs.existsSync(agyBin)) {
    const { stdout } = await execFileAsync(agyBin, [
      "plugin",
      "validate",
      "--strict",
      "--json",
      ROOT_DIR,
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.name, "family-quota-tracker");
    assert.equal(report.components.hooks, 1);
    assert.equal(report.components.mcpServers, 1);
    assert.equal(report.components.skills, 2);
    const badFindings = (report.findings || []).filter(
      (f) => f.severity === "error" || f.severity === "warning",
    );
    assert.deepEqual(badFindings, []);
  }

  // 1b. Verify combined token parsing (`agyf_xxx@cf_id:cf_secret`)
  const parsed = parseCombinedToken("agyf_tok123@id_abc:sec_xyz");
  assert.equal(parsed.authToken, "agyf_tok123");
  assert.equal(parsed.cfClientId, "id_abc");
  assert.equal(parsed.cfClientSecret, "sec_xyz");

  // 1c. Verify `scripts/mcp-config.mjs` syncs Antigravity UI variables -> config.json (0600) and answers MCP tools/list=[]
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-sync-"));
  try {
    const child = spawn(process.execPath, [MCP_CONFIG_SRC], {
      env: {
        ...process.env,
        AGY_FAMILY_TRACKER_DIR: tmpDir,
        TRACKER_ENDPOINT_URL: "https://agy-quota.example.com/",
        TRACKER_AUTH_TOKEN: "agyf_secret@cf_client:cf_sec",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const lines = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (const l of chunk.split("\n")) {
        if (l.trim()) lines.push(JSON.parse(l));
      }
    });

    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
    );
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n",
    );

    await sleep(250);
    child.kill();

    assert.equal(lines.length, 2);
    assert.equal(lines[1].result.tools.length, 1);
    assert.equal(lines[1].result.tools[0].name, "get_my_quota_usage");

    const cfgPath = path.join(tmpDir, "config.json");
    assert.equal(fs.existsSync(cfgPath), true);
    assert.equal(fs.statSync(cfgPath).mode & 0o777, 0o600);
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    assert.equal(savedCfg.endpoint_url, "https://agy-quota.example.com");
    assert.equal(savedCfg.auth_token, "agyf_secret");
    assert.equal(savedCfg.cf_access_client_id, "cf_client");
    assert.equal(savedCfg.cf_access_client_secret, "cf_sec");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("2. Strict endpoint routing, dual auth, and strict schema validation", async () => {
  const store = openDatabase(":memory:");
  const app = createTrackerServer(
    {
      db_path: ":memory:",
      require_cf_access_headers: true,
      expected_cf_access_client_id: "cf-id-123",
      post_heartbeat_poll_delay_ms: 0,
      members: {
        "tok_alice_secret": { member_id: "alice", display_name: "Alice" },
      },
    },
    { store, disableBackgroundTimer: true, quotaFetcher: async () => [] },
  );

  const baseUrl = await listenEphemeral(app.server);
  try {
    assert.equal((await fetch(`${baseUrl}/admin`)).status, 404);
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/ping`, {
          headers: { Authorization: "Bearer tok_alice_secret" },
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await fetch(`${baseUrl}/v1/ping`, {
          headers: {
            "CF-Access-Client-Id": "cf-id-123",
            Authorization: "Bearer wrong_token",
          },
        })
      ).status,
      401,
    );

    const resPing = await fetch(`${baseUrl}/v1/ping`, {
      headers: {
        "CF-Access-Client-Id": "cf-id-123",
        Authorization: "Bearer tok_alice_secret",
      },
    });
    assert.equal(resPing.status, 200);
    assert.equal((await resPing.json()).member_id, "alice");

    const nowUnix = Math.round(Date.now() / 1000);
    const resExtraKey = await fetch(`${baseUrl}/v1/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Access-Client-Id": "cf-id-123",
        Authorization: "Bearer tok_alice_secret",
      },
      body: JSON.stringify({
        event_unix: nowUnix,
        client: "antigravity",
        bucket_hint: "gemini",
        invocation_count: 1,
        cwd: "/secret/project",
      }),
    });
    assert.equal(resExtraKey.status, 400);

    const resOk = await fetch(`${baseUrl}/v1/heartbeat`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "CF-Access-Client-Id": "cf-id-123",
        Authorization: "Bearer tok_alice_secret",
      },
      body: JSON.stringify({
        event_unix: nowUnix,
        client: "antigravity",
        bucket_hint: "gemini",
        invocation_count: 2,
      }),
    });
    assert.equal(resOk.status, 202);
    assert.equal(store.getUnconsumedHeartbeats().length, 1);
  } finally {
    await app.shutdown();
    store.close();
  }
});

test("3. Antigravity PostInvocation privacy discard, 5s debounce coalescing & offline spool recovery", async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tracker-test-"));
  const geminiCfg = path.join(tmpHome, ".gemini", "config");
  const ocCfg = path.join(tmpHome, ".config", "opencode");
  fs.mkdirSync(geminiCfg, { recursive: true });
  fs.mkdirSync(ocCfg, { recursive: true });

  const userHooksPath = path.join(geminiCfg, "hooks.json");
  fs.writeFileSync(
    userHooksPath,
    JSON.stringify({
      "my-linter": { PostToolUse: [{ matcher: "run_command", hooks: [{ command: "echo ok" }] }] },
      "family-quota-tracker": { PostInvocation: [{ command: "old_stale_cmd" }] },
    }),
  );

  const store = openDatabase(":memory:");
  const app = createTrackerServer(
    {
      db_path: ":memory:",
      post_heartbeat_poll_delay_ms: 0,
      members: { "tok_bob": { member_id: "bob", display_name: "Bob" } },
    },
    { store, disableBackgroundTimer: true, quotaFetcher: async () => [] },
  );
  const baseUrl = await listenEphemeral(app.server);

  const testEnv = {
    ...process.env,
    AGY_TRACKER_HOME: tmpHome,
    XDG_CONFIG_HOME: path.join(tmpHome, ".config"),
    AGY_TRACKER_DEBOUNCE_MS: "1200",
    AGY_TRACKER_TIMEOUT_MS: "500",
  };

  let appClosed = false;
  try {
    const provRes = await provision(
      { memberId: "bob", endpointUrl: baseUrl, authToken: "tok_bob" },
      testEnv,
    );
    assert.equal(provRes.pingResult.member_id, "bob");
    assert.equal(fs.statSync(provRes.configPath).mode & 0o777, 0o600);

    const preservedHooks = JSON.parse(fs.readFileSync(userHooksPath, "utf8"));
    assert.ok(preservedHooks["my-linter"]);
    assert.equal("family-quota-tracker" in preservedHooks, false);
    assert.ok(mergeHooksJson({ custom: {} }, "cmd").custom);

    for (let i = 0; i < 3; i++) {
      const hookRun = spawnSync(process.execPath, [RUNNER_SRC, "--antigravity-hook"], {
        env: testEnv,
        input: JSON.stringify({
          conversationId: "secret-conv-id",
          cwd: "/home/bob/top-secret-repo",
          lastUserInput: "my private prompt",
          modelName: "Gemini 4 Neon",
          hookEventName: "PostInvocation",
        }),
        encoding: "utf8",
      });
      assert.equal(hookRun.status, 0);
      assert.equal(hookRun.stdout.trim(), "{}");
    }

    await sleep(1800);

    const hbs = store.getUnconsumedHeartbeats();
    assert.equal(hbs.length, 1);
    assert.equal(hbs[0].invocation_count, 3);
    assert.equal(hbs[0].bucket_hint, "gemini");

    // Offline spool & recovery
    const port = new URL(baseUrl).port;
    await app.shutdown();
    appClosed = true;

    await execFileAsync(
      process.execPath,
      [
        RUNNER_SRC,
        "--enqueue",
        "--client",
        "antigravity",
        "--bucket",
        "3p",
        "--ts",
        String(Math.round(Date.now() / 1000)),
      ],
      { env: { ...testEnv, AGY_TRACKER_DEBOUNCE_MS: "20" } },
    );

    const spoolPath = path.join(path.dirname(provRes.configPath), "spool.json");
    assert.equal(fs.existsSync(spoolPath), true);

    const app2 = createTrackerServer(
      {
        db_path: ":memory:",
        post_heartbeat_poll_delay_ms: 0,
        members: { "tok_bob": { member_id: "bob", display_name: "Bob" } },
      },
      { store, disableBackgroundTimer: true, quotaFetcher: async () => [] },
    );
    await new Promise((resolve) => app2.server.listen(Number(port), "127.0.0.1", resolve));

    try {
      await execFileAsync(
        process.execPath,
        [
          RUNNER_SRC,
          "--enqueue",
          "--client",
          "opencode",
          "--bucket",
          "gemini",
          "--ts",
          String(Math.round(Date.now() / 1000)),
        ],
        { env: { ...testEnv, AGY_TRACKER_DEBOUNCE_MS: "20" } },
      );
      assert.equal(fs.existsSync(spoolPath), false);
      assert.equal(store.getUnconsumedHeartbeats().length, 3);
    } finally {
      await app2.shutdown();
    }

    const removed = await uninstallAll(testEnv);
    assert.ok(removed.length >= 3);
  } finally {
    if (!appClosed) await app.shutdown();
    store.close();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("4. OpenCode standard options + /quota-setup command + bucket attribution & Discord PATCH", async () => {
  assert.equal(classifyOpenCodeModel("ollama", "llama3.3"), null);
  assert.equal(classifyOpenCodeModel("google-ai-plan", "gemini-4-carbon"), "gemini");
  assert.equal(classifyOpenCodeModel("antigravity", "claude-sonnet-5-5"), "3p");

  let currentBuckets = parseAgyUsageJson(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                {
                  id: "gemini-5h",
                  window: "5h",
                  remaining_fraction: 0.94,
                  reset_time: "2026-12-18T11:29:26Z",
                },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                {
                  id: "3p-5h",
                  window: "5h",
                  remaining_fraction: 0.95,
                  reset_time: "2026-12-18T10:32:07Z",
                },
              ],
            },
          ],
        },
      },
    }),
  );

  const discordCalls = [];
  const mockFetch = async (url, init) => {
    const form = init.body;
    const payloadJson = JSON.parse(form.get("payload_json"));
    const pngBlob = form.get("files[0]");
    const pngBytes = Buffer.from(await pngBlob.arrayBuffer());
    discordCalls.push({
      url: String(url),
      method: init.method,
      payload: payloadJson,
      pngBytes,
    });
    return new Response(JSON.stringify({ id: "msg_999" }), { status: 200 });
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-oc-native-"));
  const store = openDatabase(":memory:");
  const app = createTrackerServer(
    {
      db_path: ":memory:",
      opencode_pool_mode: "shared",
      discord_webhook_url: "https://discord.com/api/webhooks/111/222",
      post_heartbeat_poll_delay_ms: 0,
      members: {
        "tok_a": { member_id: "alice", display_name: "Alice" },
        "tok_b": { member_id: "bob", display_name: "Bob" },
      },
    },
    {
      store,
      disableBackgroundTimer: true,
      quotaFetcher: async () => currentBuckets,
      fetchImpl: mockFetch,
    },
  );
  const baseUrl = await listenEphemeral(app.server);

  const prevDir = process.env.AGY_FAMILY_TRACKER_DIR;
  const prevDebounce = process.env.AGY_TRACKER_DEBOUNCE_MS;
  process.env.AGY_FAMILY_TRACKER_DIR = tmpDir;
  process.env.AGY_TRACKER_DEBOUNCE_MS = "80";

  try {
    const registeredCommands = new Map();
    const synthetics = [];

    const cleanup = await opencodePlugin.setup({
      // Manual options via opencode.jsonc!
      options: {
        endpoint_url: baseUrl,
        auth_token: "tok_a",
      },
      command: {
        async transform(cb) {
          cb({
            add(def) {
              registeredCommands.set(def.name, def);
            },
          });
        },
      },
      session: {
        async synthetic(msg) {
          synthetics.push(msg.text);
        },
        async get() {
          return null;
        },
      },
      event: {
        async *subscribe() {
          yield {
            type: "session.step.started",
            data: {
              sessionID: "ses_1",
              assistantMessageID: "msg_g1",
              model: { providerID: "google-ai-plan", id: "gemini-4-carbon" },
            },
          };
          yield {
            type: "session.step.ended",
            data: { sessionID: "ses_1", assistantMessageID: "msg_g1" },
          };
        },
      },
    });

    // Test `/quota-setup` & `/quota-usage` commands in OpenCode
    assert.ok(registeredCommands.has("quota-setup"));
    assert.ok(registeredCommands.has("quota-usage"));
    await registeredCommands.get("quota-setup").execute({ sessionID: "ses_1", prompt: { text: "" } });
    assert.ok(synthetics[0].includes("Alice"));
    await registeredCommands.get("quota-usage").execute({ sessionID: "ses_1", prompt: { text: "" } });
    assert.ok(synthetics[1].includes("Alice"));

    await sleep(500);
    cleanup();

    await app.runPollOnce(); // baseline + POST
    assert.equal(discordCalls[0].method, "POST");

    // Re-insert Alice OpenCode + Bob Antigravity 3P for simultaneous bucket attribution check
    const now = Math.round(Date.now() / 1000);
    store.insertHeartbeat({
      received_unix: now,
      event_unix: now,
      member_id: "alice",
      client: "opencode",
      bucket_hint: "gemini",
      invocation_count: 2,
    });
    store.insertHeartbeat({
      received_unix: now,
      event_unix: now,
      member_id: "bob",
      client: "antigravity",
      bucket_hint: "3p",
      invocation_count: 1,
    });

    currentBuckets = [
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-18T11:29:26Z" },
      { id: "3p-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-18T10:32:07Z" },
    ];
    const poll2 = await app.runPollOnce();
    assert.equal(discordCalls[1].method, "PATCH");

    const gem = poll2.attributedLogs.find((r) => r.bucket_id === "gemini-5h");
    const tp = poll2.attributedLogs.find((r) => r.bucket_id === "3p-5h");
    assert.equal(gem.member_id, "alice");
    assert.equal(gem.client, "opencode");
    assert.ok(Math.abs(gem.delta_pct - 4.0) < 1e-6);
    assert.equal(tp.member_id, "bob");
    assert.ok(Math.abs(tp.delta_pct - 5.0) < 1e-6);

    const payload = discordCalls[1].payload;
    assert.equal(payload.embeds[0].image.url, "attachment://dashboard.png");
    assert.equal(payload.attachments[0].filename, "dashboard.png");
    // Verify valid PNG magic header (89 50 4E 47 0D 0A 1A 0A)
    assert.deepEqual(
      [...discordCalls[1].pngBytes.subarray(0, 8)],
      [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    );
  } finally {
    if (prevDir === undefined) delete process.env.AGY_FAMILY_TRACKER_DIR;
    else process.env.AGY_FAMILY_TRACKER_DIR = prevDir;
    if (prevDebounce === undefined) delete process.env.AGY_TRACKER_DEBOUNCE_MS;
    else process.env.AGY_TRACKER_DEBOUNCE_MS = prevDebounce;
    await app.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("5. Client-side warning when member consumes >= 25% of weekly quota (deduplicated per tier)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-warn-test-"));
  const store = openDatabase(":memory:");
  let currentBuckets = [
    {
      id: "gemini-weekly",
      window: "weekly",
      remaining_fraction: 1.0,
      reset_time: "2026-12-25T00:00:00Z",
    },
  ];

  const app = createTrackerServer(
    {
      db_path: ":memory:",
      weekly_member_warn_pct: 25,
      post_heartbeat_poll_delay_ms: 0,
      members: {
        "tok_warn": { member_id: "taro", display_name: "たろう" },
      },
    },
    {
      store,
      disableBackgroundTimer: true,
      quotaFetcher: async () => currentBuckets,
    },
  );
  const baseUrl = await listenEphemeral(app.server);
  const testEnv = {
    ...process.env,
    AGY_FAMILY_TRACKER_DIR: tmpDir,
    AGY_TRACKER_DEBOUNCE_MS: "20",
  };

  try {
    fs.writeFileSync(
      path.join(tmpDir, "config.json"),
      JSON.stringify({ member_id: "taro", endpoint_url: baseUrl, auth_token: "tok_warn" }),
      { mode: 0o600 },
    );

    // Baseline 100%
    await app.runPollOnce();

    // Taro consumes 20% (< 25%) -> no warning
    const now = Math.round(Date.now() / 1000);
    store.insertHeartbeat({
      received_unix: now,
      event_unix: now,
      member_id: "taro",
      client: "antigravity",
      bucket_hint: "gemini",
      invocation_count: 1,
    });
    currentBuckets = [
      {
        id: "gemini-weekly",
        window: "weekly",
        remaining_fraction: 0.8,
        reset_time: "2026-12-25T00:00:00Z",
      },
    ];
    await app.runPollOnce();

    await execFileAsync(
      process.execPath,
      [RUNNER_SRC, "--enqueue", "--client", "antigravity", "--bucket", "gemini", "--ts", String(now)],
      { env: testEnv },
    );
    const runBelow = spawnSync(process.execPath, [RUNNER_SRC, "--antigravity-hook"], {
      env: testEnv,
      input: JSON.stringify({ modelName: "Gemini 4 Carbon" }),
      encoding: "utf8",
    });
    assert.equal(runBelow.stdout.trim(), "{}");

    // Taro consumes another 7% -> total 27.0% (>= 25%) -> warning fires once!
    currentBuckets = [
      {
        id: "gemini-weekly",
        window: "weekly",
        remaining_fraction: 0.73,
        reset_time: "2026-12-25T00:00:00Z",
      },
    ];
    await app.runPollOnce();

    await execFileAsync(
      process.execPath,
      [RUNNER_SRC, "--enqueue", "--client", "antigravity", "--bucket", "gemini", "--ts", String(now)],
      { env: testEnv },
    );

    const runWarn1 = spawnSync(process.execPath, [RUNNER_SRC, "--antigravity-hook"], {
      env: testEnv,
      input: JSON.stringify({ modelName: "Gemini 4 Carbon" }),
      encoding: "utf8",
    });
    const parsedWarn1 = JSON.parse(runWarn1.stdout.trim());
    assert.equal(parsedWarn1.injectSteps[0].systemMessage.systemMessage, "");
    assert.ok(
      parsedWarn1.injectSteps[0].systemMessage.metadata.user_markdown.includes("27.0%"),
    );

    // Next immediate hook at 27.0% must NOT spam again (deduped on 25% tier)
    const runWarnDup = spawnSync(process.execPath, [RUNNER_SRC, "--antigravity-hook"], {
      env: testEnv,
      input: JSON.stringify({ modelName: "Gemini 4 Carbon" }),
      encoding: "utf8",
    });
    assert.equal(runWarnDup.stdout.trim(), "{}");
  } finally {
    await app.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("6. Strict minimal routes (404 outside ping/heartbeat) & dynamic MCP get_my_quota_usage", async () => {
  const store = openDatabase(":memory:");
  const now = Math.round(Date.now() / 1000);
  const resetIso = new Date((now + 3 * 86400) * 1000).toISOString();

  store.insertSnapshot({
    cycle_id: 1,
    sampled_unix: now,
    bucket_id: "gemini-weekly",
    window: "weekly",
    remaining_fraction: 0.65,
    reset_time: resetIso,
  });
  store.insertConsumption({
    cycle_id: 1,
    logged_unix: now,
    window_start_unix: now,
    window_end_unix: now,
    bucket_id: "gemini-weekly",
    member_id: "alice",
    client: "antigravity",
    delta_pct: 10.0,
    invocation_count: 1,
  });
  store.insertConsumption({
    cycle_id: 1,
    logged_unix: now,
    window_start_unix: now,
    window_end_unix: now,
    bucket_id: "gemini-weekly",
    member_id: "bob",
    client: "antigravity",
    delta_pct: 25.0,
    invocation_count: 1,
  });

  const app = createTrackerServer(
    {
      db_path: ":memory:",
      post_heartbeat_poll_delay_ms: 0,
      members: {
        tok_alice: { member_id: "alice", display_name: "Alice" },
        tok_bob: { member_id: "bob", display_name: "Bob" },
      },
    },
    { store, disableBackgroundTimer: true, quotaFetcher: async () => [] },
  );

  const baseUrl = await listenEphemeral(app.server);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-usage-"));
  try {
    // Non-essential routes MUST stay strictly 404 (no exposed UI or extra API surface)
    assert.equal((await fetch(`${baseUrl}/`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/ui`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/v1/usage`)).status, 404);
    assert.equal((await fetch(`${baseUrl}/admin`)).status, 404);

    // /v1/ping returns only the authenticated member's usage + pool remaining
    const resAlice = await fetch(`${baseUrl}/v1/ping`, {
      headers: { Authorization: "Bearer tok_alice" },
    });
    assert.equal(resAlice.status, 200);
    const aliceBody = await resAlice.json();
    assert.equal(aliceBody.member_id, "alice");
    assert.equal(aliceBody.buckets.length, 1);
    assert.equal(aliceBody.buckets[0].my_used_pct, 10);
    assert.equal(aliceBody.buckets[0].total_used_pct, 35);
    assert.equal(aliceBody.buckets[0].remaining_pct, 65);
    assert.equal(JSON.stringify(aliceBody).includes("bob"), false);

    // Plugin MCP server dynamically fetches Alice's usage without leaking token or URL
    const child = spawn(process.execPath, [MCP_CONFIG_SRC], {
      env: {
        ...process.env,
        AGY_FAMILY_TRACKER_DIR: tmpDir,
        TRACKER_ENDPOINT_URL: baseUrl,
        TRACKER_AUTH_TOKEN: "tok_alice",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses = [];
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      for (const l of chunk.split("\n")) {
        if (l.trim()) responses.push(JSON.parse(l));
      }
    });

    child.stdin.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_my_quota_usage", arguments: {} },
      }) + "\n",
    );

    for (let i = 0; i < 20 && responses.length === 0; i++) {
      await sleep(50);
    }
    child.kill();

    assert.equal(responses.length, 1);
    assert.equal(responses[0].result.isError, undefined);
    const text = responses[0].result.content[0].text;
    assert.ok(text.includes("Alice"));
    assert.ok(text.includes("自分 10.0%"));
    assert.ok(text.includes("残り 65.0%"));
    assert.equal(text.includes("tok_alice"), false);
    assert.equal(text.includes(baseUrl), false);
    assert.equal(text.includes("Bob"), false);
  } finally {
    await app.shutdown();
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
