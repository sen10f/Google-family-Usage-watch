#!/usr/bin/env node
// Generates per-member Bearer tokens in server/config.json and displays the URL + Token to enter in Antigravity / OpenCode.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SERVER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG_PATH = process.env.AGY_SERVER_CONFIG || path.join(SERVER_DIR, "config.json");
const EXAMPLE_PATH = path.join(SERVER_DIR, "config.example.json");

function ensureConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    const template = JSON.parse(fs.readFileSync(EXAMPLE_PATH, "utf8"));
    template.members = {};
    fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(template, null, 2)}\n`, { mode: 0o600 });
  }
  return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
}

function saveConfig(cfg) {
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(cfg, null, 2)}\n`, { mode: 0o600 });
  try {
    fs.chmodSync(CONFIG_PATH, 0o600);
  } catch {}
}

const [cmd, memberId, displayName, publicEndpoint] = process.argv.slice(2);

if (cmd === "add" && memberId) {
  const cfg = ensureConfig();
  cfg.members = cfg.members || {};

  for (const [tok, info] of Object.entries(cfg.members)) {
    if (info && info.member_id === memberId) delete cfg.members[tok];
  }

  const token = `agyf_${crypto.randomBytes(24).toString("base64url")}`;
  cfg.members[token] = {
    member_id: memberId,
    display_name: displayName || memberId,
  };
  saveConfig(cfg);

  const endpoint = publicEndpoint || "https://agy-quota.example.com";
  const userPasteToken =
    cfg.cf_access_client_id && cfg.cf_access_client_secret
      ? `${token}@${cfg.cf_access_client_id}:${cfg.cf_access_client_secret}`
      : token;

  console.log(`メンバー '${memberId}' (${displayName || memberId}) のトークンを発行しました。\n`);
  console.log(`プラグイン設定画面に入力する値:`);
  console.log(`  Dashboard Endpoint URL : ${endpoint}`);
  console.log(`  Member Bearer Token    : ${userPasteToken}`);
} else if (cmd === "list") {
  const cfg = ensureConfig();
  const entries = Object.entries(cfg.members || {});
  if (entries.length === 0) {
    console.log("登録済みメンバーはありません。");
  } else {
    for (const [tok, info] of entries) {
      console.log(`- ${info.member_id} (${info.display_name || info.member_id}): ${tok.slice(0, 10)}...`);
    }
  }
} else {
  console.log(`Usage:
  npm run members -- add <member_id> [display_name] [https://tunnel.example.com]
  npm run members -- list`);
}
