#!/usr/bin/env node
// Optional one-command CLI provisioner (alternative to standard `agy plugin install` / `opencode plugin add`).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { pingEndpoint, saveSharedConfig } from "./core-runner.mjs";

const SCRIPTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(SCRIPTS_DIR, "..");
const HOOK_KEY = "family-quota-tracker";

export function mergeHooksJson(existing, commandStr) {
  const base =
    existing && typeof existing === "object" && !Array.isArray(existing)
      ? { ...existing }
      : {};
  base[HOOK_KEY] = {
    PostInvocation: [
      {
        type: "command",
        command: commandStr,
        timeout: 5,
      },
    ],
  };
  return base;
}

export function unmergeHooksJson(existing) {
  if (!existing || typeof existing !== "object" || Array.isArray(existing)) {
    return existing;
  }
  const copy = { ...existing };
  delete copy[HOOK_KEY];
  return copy;
}

function resolvePaths(env = process.env) {
  const home = env.AGY_TRACKER_HOME || os.homedir();
  const trackerDir =
    env.AGY_FAMILY_TRACKER_DIR || path.join(home, ".config", "agy-family-tracker");
  const geminiConfigDir = path.join(home, ".gemini", "config");

  const opencodeDirs = [];
  const xdgConfig = env.XDG_CONFIG_HOME || path.join(home, ".config");
  opencodeDirs.push(path.join(xdgConfig, "opencode"));

  if (env.APPDATA) {
    const appDataDir = path.join(env.APPDATA, "opencode");
    if (path.resolve(appDataDir) !== path.resolve(opencodeDirs[0])) {
      opencodeDirs.push(appDataDir);
    }
  }

  return { home, trackerDir, geminiConfigDir, opencodeDirs };
}

export async function uninstallAll(env = process.env) {
  const { trackerDir, geminiConfigDir, opencodeDirs } = resolvePaths(env);
  const removed = [];

  const agyPluginDir = path.join(geminiConfigDir, "plugins", HOOK_KEY);
  if (fs.existsSync(agyPluginDir)) {
    fs.rmSync(agyPluginDir, { recursive: true, force: true });
    removed.push(agyPluginDir);
  }

  const rootHooksPath = path.join(geminiConfigDir, "hooks.json");
  if (fs.existsSync(rootHooksPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(rootHooksPath, "utf8"));
      if (parsed && typeof parsed === "object" && HOOK_KEY in parsed) {
        const cleaned = unmergeHooksJson(parsed);
        fs.writeFileSync(rootHooksPath, `${JSON.stringify(cleaned, null, 2)}\n`);
        removed.push(`${rootHooksPath} (${HOOK_KEY})`);
      }
    } catch {}
  }

  for (const ocDir of opencodeDirs) {
    for (const rel of [path.join("plugins", HOOK_KEY), path.join("plugins", `${HOOK_KEY}.js`)]) {
      const target = path.join(ocDir, rel);
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
        removed.push(target);
      }
    }
  }

  if (fs.existsSync(trackerDir)) {
    fs.rmSync(trackerDir, { recursive: true, force: true });
    removed.push(trackerDir);
  }

  return removed;
}

export async function provision(opts, env = process.env) {
  if (!opts.endpointUrl || !opts.authToken) {
    throw new Error("--endpoint と --token は必須です。");
  }

  const prevHome = process.env.AGY_TRACKER_HOME;
  const prevDir = process.env.AGY_FAMILY_TRACKER_DIR;
  if (env.AGY_TRACKER_HOME) process.env.AGY_TRACKER_HOME = env.AGY_TRACKER_HOME;
  if (env.AGY_FAMILY_TRACKER_DIR) process.env.AGY_FAMILY_TRACKER_DIR = env.AGY_FAMILY_TRACKER_DIR;

  let saved;
  try {
    saved = saveSharedConfig(opts);
  } finally {
    if (prevHome === undefined) delete process.env.AGY_TRACKER_HOME;
    else process.env.AGY_TRACKER_HOME = prevHome;
    if (prevDir === undefined) delete process.env.AGY_FAMILY_TRACKER_DIR;
    else process.env.AGY_FAMILY_TRACKER_DIR = prevDir;
  }

  const { trackerDir, geminiConfigDir, opencodeDirs } = resolvePaths(env);
  const installedRunnerPath = path.join(trackerDir, "core-runner.mjs");
  fs.copyFileSync(path.join(SCRIPTS_DIR, "core-runner.mjs"), installedRunnerPath);
  try {
    fs.chmodSync(installedRunnerPath, 0o755);
  } catch {}

  const installedTargets = [];

  if (fs.existsSync(geminiConfigDir)) {
    const rootHooksPath = path.join(geminiConfigDir, "hooks.json");
    if (fs.existsSync(rootHooksPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(rootHooksPath, "utf8"));
        if (parsed && typeof parsed === "object" && HOOK_KEY in parsed) {
          fs.writeFileSync(
            rootHooksPath,
            `${JSON.stringify(unmergeHooksJson(parsed), null, 2)}\n`,
          );
        }
      } catch {}
    }

    const pluginDir = path.join(geminiConfigDir, "plugins", HOOK_KEY);
    fs.mkdirSync(path.join(pluginDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(pluginDir, "assets"), { recursive: true });
    fs.copyFileSync(path.join(PLUGIN_ROOT, "plugin.json"), path.join(pluginDir, "plugin.json"));
    fs.copyFileSync(path.join(PLUGIN_ROOT, "hooks.json"), path.join(pluginDir, "hooks.json"));
    fs.copyFileSync(
      path.join(PLUGIN_ROOT, "assets", "logo.svg"),
      path.join(pluginDir, "assets", "logo.svg"),
    );
    fs.copyFileSync(
      path.join(SCRIPTS_DIR, "core-runner.mjs"),
      path.join(pluginDir, "scripts", "core-runner.mjs"),
    );
    installedTargets.push(`Antigravity (${pluginDir})`);
  }

  for (const ocDir of opencodeDirs) {
    if (fs.existsSync(ocDir)) {
      const pkgDir = path.join(ocDir, "plugins", HOOK_KEY);
      fs.mkdirSync(path.join(pkgDir, "scripts"), { recursive: true });
      fs.copyFileSync(path.join(PLUGIN_ROOT, "package.json"), path.join(pkgDir, "package.json"));
      fs.copyFileSync(
        path.join(SCRIPTS_DIR, "core-runner.mjs"),
        path.join(pkgDir, "scripts", "core-runner.mjs"),
      );
      fs.copyFileSync(
        path.join(SCRIPTS_DIR, "opencode-plugin.mjs"),
        path.join(pkgDir, "scripts", "opencode-plugin.mjs"),
      );
      installedTargets.push(`OpenCode (${pkgDir})`);
    }
  }

  let pingResult = null;
  if (!opts.skipPing) {
    pingResult = await pingEndpoint(saved.config);
  }

  return {
    configPath: saved.configPath,
    installedRunnerPath,
    installedTargets,
    pingResult,
  };
}

function parseCliArgs(argv) {
  const opts = { uninstall: false, skipPing: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--uninstall") opts.uninstall = true;
    else if (a === "--skip-ping") opts.skipPing = true;
    else if (a === "--member-id") opts.memberId = argv[++i];
    else if (a === "--endpoint") opts.endpointUrl = argv[++i];
    else if (a === "--token") opts.authToken = argv[++i];
    else if (a === "--cf-client-id") opts.cfClientId = argv[++i];
    else if (a === "--cf-client-secret") opts.cfClientSecret = argv[++i];
    else if (a === "-h" || a === "--help") opts.help = true;
  }
  return opts;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(
      "Usage: node scripts/provision.mjs --endpoint <https://...> --token <agyf_...> [--member-id <name>] | --uninstall",
    );
    return;
  }
  if (opts.uninstall) {
    const removed = await uninstallAll();
    console.log(removed.length ? `削除完了:\n  ${removed.join("\n  ")}` : "削除対象なし");
    return;
  }
  const res = await provision(opts);
  console.log(`設定保存: ${res.configPath} (0600)`);
  for (const t of res.installedTargets) console.log(`導入済み: ${t}`);
  if (res.pingResult) {
    console.log(`疎通OK: member_id=${res.pingResult.member_id}`);
  }
  console.log("起動中の Antigravity IDE / App / OpenCode を一度再起動してください。");
}

if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
) {
  main().catch((err) => {
    console.error(`エラー: ${err && err.message ? err.message : String(err)}`);
    process.exit(1);
  });
}
