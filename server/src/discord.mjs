const ESC = "\u001b";
const RESET = `${ESC}[0m`;
const ANSI_GRAY = `${ESC}[0;30m`;
const ANSI_WHITE = `${ESC}[0;37m`;
const ANSI_BOLD_WHITE = `${ESC}[1;37m`;

// Distinct Discord-supported 3-bit ANSI foreground palette automatically assigned per user
const USER_PALETTE = [
  `${ESC}[1;36m`, // Cyan
  `${ESC}[1;33m`, // Yellow
  `${ESC}[1;35m`, // Magenta
  `${ESC}[1;32m`, // Green
  `${ESC}[1;34m`, // Blue
  `${ESC}[1;31m`, // Red
];

const BUCKET_LABELS = {
  "gemini-5h": "Gemini 5h",
  "gemini-weekly": "Gemini Weekly",
  "3p-5h": "Claude/GPT 5h",
  "3p-weekly": "Claude/GPT Weekly",
};

const BAR_WIDTH = 20;

export function allocateBarCells(segments, totalCells) {
  const valid = segments.filter((s) => s.weight > 0);
  if (valid.length === 0 || totalCells <= 0) return [];

  const totalWeight = valid.reduce((sum, s) => sum + s.weight, 0);
  if (totalWeight <= 0) return [];

  const items = valid.map((s, idx) => {
    const exact = (s.weight / totalWeight) * totalCells;
    const cells = Math.floor(exact);
    return { ...s, idx, cells, remainder: exact - cells };
  });

  let leftover = totalCells - items.reduce((sum, x) => sum + x.cells, 0);
  items.sort((a, b) => b.remainder - a.remainder || a.idx - b.idx);
  for (let i = 0; i < leftover; i++) {
    items[i % items.length].cells += 1;
  }
  items.sort((a, b) => a.idx - b.idx);
  return items.filter((x) => x.cells > 0);
}

function renderSegments(allocated) {
  return allocated.map((seg) => `${seg.ansi}${seg.char.repeat(seg.cells)}${RESET}`).join("");
}

function formatCountdown(resetIso, nowUnix) {
  if (!resetIso) return "";
  const resetSec = Math.round(Date.parse(String(resetIso)) / 1000);
  if (!Number.isFinite(resetSec)) return "";
  const diff = Math.max(0, resetSec - nowUnix);
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  if (days > 0) return `あと${days}d${String(hours).padStart(2, "0")}h`;
  return `あと${hours}h${String(mins).padStart(2, "0")}m`;
}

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

export function buildDashboardEmbed(store, config, nowUnix = Math.round(Date.now() / 1000)) {
  const snapshots = store.getAllLatestSnapshots();

  // Ordered member directory & deterministic ANSI color assignment
  const memberNames = new Map();
  for (const info of Object.values(config.members || {})) {
    if (info && info.member_id && !memberNames.has(info.member_id)) {
      memberNames.set(info.member_id, info.display_name || info.member_id);
    }
  }

  const bucketOrder = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
  const snapMap = new Map(snapshots.map((s) => [s.bucket_id, s]));
  const orderedSnaps = [
    ...bucketOrder.map((id) => snapMap.get(id)).filter(Boolean),
    ...snapshots.filter((s) => !bucketOrder.includes(s.bucket_id)),
  ];

  // Collect any additional member_ids present in consumption logs
  const bucketRowsMap = new Map();
  for (const s of orderedSnaps) {
    const since = windowStartForSnapshot(s, nowUnix);
    const rows = store.getConsumptionForBucketSince(s.bucket_id, since);
    bucketRowsMap.set(s.bucket_id, rows);
    for (const r of rows) {
      if (r.member_id && r.member_id !== "unattributed" && !memberNames.has(r.member_id)) {
        memberNames.set(r.member_id, r.member_id);
      }
    }
  }

  const memberIds = [...memberNames.keys()];
  const memberColor = new Map(
    memberIds.map((id, i) => [id, USER_PALETTE[i % USER_PALETTE.length]]),
  );

  const lines = [];

  if (memberIds.length > 0) {
    const legend = memberIds
      .map((id) => `${memberColor.get(id)}■ ${memberNames.get(id)}${RESET}`)
      .join("   ");
    lines.push(legend, "");
  }

  if (orderedSnaps.length === 0) {
    lines.push("まだクォータ残量スナップショットがありません。");
  } else {
    for (let idx = 0; idx < orderedSnaps.length; idx++) {
      const s = orderedSnaps[idx];
      const remFrac = Math.max(0, Math.min(1, Number(s.remaining_fraction) || 0));
      const remPct = (remFrac * 100).toFixed(1);
      const usedPct = Math.max(0, (1 - remFrac) * 100);
      const label = BUCKET_LABELS[s.bucket_id] || s.bucket_id;
      const resetTxt = formatCountdown(s.reset_time, nowUnix);
      const headerRight = resetTxt ? `残 ${remPct}% (${resetTxt})` : `残 ${remPct}%`;

      lines.push(`${ANSI_BOLD_WHITE}[${label}]${RESET} ${headerRight}`);

      const rows = bucketRowsMap.get(s.bucket_id) || [];
      const deltaByMember = new Map();
      let userSumDelta = 0;
      for (const r of rows) {
        const d = Math.max(0, Number(r.total_delta_pct) || 0);
        if (d <= 0 || r.member_id === "unattributed") continue;
        deltaByMember.set(r.member_id, (deltaByMember.get(r.member_id) || 0) + d);
        userSumDelta += d;
      }

      // 1. Pool gauge (used colored by user + untracked dim white + gray remaining)
      const remCells = Math.round(remFrac * BAR_WIDTH);
      const usedCells = BAR_WIDTH - remCells;
      const poolSegments = [];
      for (const id of memberIds) {
        const d = deltaByMember.get(id) || 0;
        if (d > 0) {
          poolSegments.push({ ansi: memberColor.get(id), char: "█", weight: d });
        }
      }
      if (usedPct > userSumDelta + 0.2) {
        poolSegments.push({
          ansi: ANSI_WHITE,
          char: "▓",
          weight: usedPct - userSumDelta,
        });
      }
      const allocatedUsed = allocateBarCells(poolSegments, usedCells);
      const usedBar =
        allocatedUsed.length > 0
          ? renderSegments(allocatedUsed)
          : usedCells > 0
            ? `${ANSI_WHITE}${"▓".repeat(usedCells)}${RESET}`
            : "";
      const remBar = remCells > 0 ? `${ANSI_GRAY}${"░".repeat(remCells)}${RESET}` : "";
      lines.push(`残量 ${usedBar}${remBar}`);

      // 2. User proportion gauge (100% of tracked user consumption colored by user share)
      if (userSumDelta > 0.001) {
        const shareSegments = memberIds
          .filter((id) => (deltaByMember.get(id) || 0) > 0)
          .map((id) => ({
            id,
            ansi: memberColor.get(id),
            char: "█",
            weight: deltaByMember.get(id),
          }));
        const shareBar = renderSegments(allocateBarCells(shareSegments, BAR_WIDTH));
        const pctTexts = shareSegments
          .map((seg) => {
            const share = Math.round((seg.weight / userSumDelta) * 100);
            return `${seg.ansi}${memberNames.get(seg.id)} ${share}%${RESET}`;
          })
          .join(" / ");
        lines.push(`割合 ${shareBar} ${pctTexts}`);
      } else {
        lines.push(`割合 ${ANSI_GRAY}${"─".repeat(BAR_WIDTH)} 記録なし${RESET}`);
      }

      if (idx < orderedSnaps.length - 1) lines.push("");
    }
  }

  const description = "```ansi\n" + lines.join("\n") + "\n```";

  const minRemaining = orderedSnaps.reduce(
    (min, s) => Math.min(min, Number(s.remaining_fraction) ?? 1),
    1,
  );
  const color = minRemaining < 0.15 ? 0xe74c3c : minRemaining < 0.4 ? 0xf39c12 : 0x2ecc71;

  return {
    embeds: [
      {
        title: "ファミリー クォータ使用状況",
        description: description.slice(0, 4096),
        color,
        timestamp: new Date(nowUnix * 1000).toISOString(),
      },
    ],
  };
}

function buildWebhookEndpoint(rawWebhookUrl, messageId = null) {
  const u = new URL(rawWebhookUrl);
  const threadId = u.searchParams.get("thread_id");
  u.search = "";
  const basePath = u.pathname.replace(/\/+$/, "");
  if (messageId) {
    u.pathname = `${basePath}/messages/${encodeURIComponent(messageId)}`;
    if (threadId) u.searchParams.set("thread_id", threadId);
  } else {
    u.pathname = basePath;
    u.searchParams.set("wait", "true");
    if (threadId) u.searchParams.set("thread_id", threadId);
  }
  return u.toString();
}

export async function syncDiscordDashboard(store, config, options = {}) {
  const webhookUrl = config.discord_webhook_url;
  if (!webhookUrl) return { skipped: true };

  const fetchImpl = options.fetchImpl || fetch;
  const payload = buildDashboardEmbed(store, config, options.nowUnix);
  const existingMessageId = store.getKv("discord_message_id");

  if (existingMessageId) {
    const patchUrl = buildWebhookEndpoint(webhookUrl, existingMessageId);
    const res = await fetchImpl(patchUrl, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(8000),
    });
    if (res.ok) {
      return { ok: true, method: "PATCH", messageId: existingMessageId };
    }
    if (res.status !== 404) {
      const errText = await res.text().catch(() => "");
      throw new Error(`Discord PATCH failed (${res.status}): ${errText.slice(0, 200)}`);
    }
  }

  const postUrl = buildWebhookEndpoint(webhookUrl, null);
  const res = await fetchImpl(postUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`Discord POST failed (${res.status}): ${errText.slice(0, 200)}`);
  }
  const created = await res.json();
  if (created && created.id) {
    store.setKv("discord_message_id", String(created.id));
  }
  return { ok: true, method: "POST", messageId: created?.id || null };
}
