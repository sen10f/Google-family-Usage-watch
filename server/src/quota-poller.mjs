import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/**
 * Parses `agy usage --json` output into normalized bucket objects:
 * [{ id, name, window, remaining_fraction, reset_time }]
 */
export function parseAgyUsageJson(rawText) {
  const parsed = typeof rawText === "string" ? JSON.parse(rawText) : rawText;
  const groups = parsed?.command?.data?.groups;
  if (!Array.isArray(groups)) {
    throw new Error("agy usage JSON に command.data.groups が見つかりません。");
  }
  const buckets = [];
  for (const g of groups) {
    for (const b of g?.buckets || []) {
      if (!b || typeof b.id !== "string" || typeof b.remaining_fraction !== "number") {
        continue;
      }
      buckets.push({
        id: b.id,
        group_name: g.name || "",
        name: b.name || b.id,
        window: b.window || (b.id.endsWith("-5h") ? "5h" : "weekly"),
        remaining_fraction: Math.max(0, Math.min(1, b.remaining_fraction)),
        reset_time: b.reset_time || "",
      });
    }
  }
  if (buckets.length === 0) {
    throw new Error("agy usage JSON から有効なクォータバケットを取得できませんでした。");
  }
  return buckets;
}

export function resolveAgyBinary(configuredBin) {
  if (configuredBin && configuredBin !== "agy") return configuredBin;
  const localCandidate = path.join(os.homedir(), ".local", "bin", "agy");
  return configuredBin || localCandidate;
}

export async function fetchQuotaFromAgyCli(agyBin = "agy", timeoutMs = 15_000) {
  const candidates =
    agyBin === "agy"
      ? ["agy", path.join(os.homedir(), ".local", "bin", "agy")]
      : [agyBin];

  const env = { ...process.env };
  // On headless Linux servers signed into `agy` over SSH, `agy` uses file-backed OAuth
  // credentials when SSH_CONNECTION is present instead of desktop D-Bus SecretService.
  if (
    process.platform === "linux" &&
    !env.SSH_CONNECTION &&
    fs.existsSync(
      path.join(os.homedir(), ".gemini", "antigravity-cli", "antigravity-oauth-token-unified"),
    )
  ) {
    env.SSH_CONNECTION = "1";
  }

  let lastErr = null;
  for (const bin of candidates) {
    try {
      const { stdout } = await execFileAsync(bin, ["usage", "--json"], {
        timeout: timeoutMs,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
        env,
      });
      return parseAgyUsageJson(stdout);
    } catch (err) {
      lastErr = err;
      if (err && err.code === "ENOENT") continue;
      break;
    }
  }
  throw lastErr || new Error("agy usage --json の実行に失敗しました。");
}
