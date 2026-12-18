function progressBar(fraction, width = 12) {
  const clamped = Math.max(0, Math.min(1, Number(fraction) || 0));
  const filled = Math.round(clamped * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

function discordRelTime(isoOrUnix) {
  if (!isoOrUnix) return "-";
  const sec =
    typeof isoOrUnix === "number"
      ? Math.round(isoOrUnix)
      : Math.round(Date.parse(String(isoOrUnix)) / 1000);
  if (!Number.isFinite(sec) || sec <= 0) return "-";
  return `<t:${sec}:R>`;
}

function fmtPct(v) {
  const n = Number(v) || 0;
  return `${n.toFixed(1)}%`;
}

export function buildDashboardEmbed(store, config, nowUnix = Math.round(Date.now() / 1000)) {
  const snapshots = store.getAllLatestSnapshots();
  const since5h = nowUnix - 5 * 3600;
  const since7d = nowUnix - 7 * 86400;

  const cons5h = store.getConsumptionSince(since5h);
  const cons7d = store.getConsumptionSince(since7d);
  const hb5h = store.getHeartbeatStatsSince(since5h);
  const hb7d = store.getHeartbeatStatsSince(since7d);
  const lastActive = store.getLastActiveByMemberClient();

  const memberNames = new Map();
  for (const info of Object.values(config.members || {})) {
    if (info && info.member_id) {
      memberNames.set(info.member_id, info.display_name || info.member_id);
    }
  }

  // 1. Shared pool remaining bars
  const bucketOrder = ["gemini-5h", "gemini-weekly", "3p-5h", "3p-weekly"];
  const snapMap = new Map(snapshots.map((s) => [s.bucket_id, s]));
  const orderedSnaps = [
    ...bucketOrder.map((id) => snapMap.get(id)).filter(Boolean),
    ...snapshots.filter((s) => !bucketOrder.includes(s.bucket_id)),
  ];

  const poolLines =
    orderedSnaps.length === 0
      ? ["まだクォータ残量スナップショットがありません。"]
      : orderedSnaps.map((s) => {
          const pct = (Number(s.remaining_fraction) * 100).toFixed(1);
          const bar = progressBar(s.remaining_fraction, 10);
          const reset = s.reset_time ? `リセット ${discordRelTime(s.reset_time)}` : "";
          return `\`${s.bucket_id.padEnd(13)}\` \`${bar}\` **${pct}%** ${reset}`.trim();
        });

  // 2. Per-member consumption (5h & 7d)
  const allMemberIds = new Set([...memberNames.keys()]);
  for (const r of [...cons5h, ...cons7d, ...hb5h, ...hb7d]) {
    if (r.member_id) allMemberIds.add(r.member_id);
  }

  const sumCons = (rows, memberId, bucketId, clientFilter = null) =>
    rows
      .filter(
        (r) =>
          r.member_id === memberId &&
          r.bucket_id === bucketId &&
          (clientFilter ? r.client === clientFilter : true),
      )
      .reduce((acc, r) => acc + (Number(r.total_delta_pct) || 0), 0);

  const sumHb = (rows, memberId, clientFilter = null) =>
    rows
      .filter(
        (r) => r.member_id === memberId && (clientFilter ? r.client === clientFilter : true),
      )
      .reduce((acc, r) => acc + (Number(r.invocations) || 0), 0);

  const lastSeenOf = (memberId, clientFilter = null) => {
    let maxTs = 0;
    for (const r of lastActive) {
      if (r.member_id !== memberId) continue;
      if (clientFilter && r.client !== clientFilter) continue;
      if (r.last_event_unix > maxTs) maxTs = r.last_event_unix;
    }
    return maxTs;
  };

  const memberLines = [];
  for (const memberId of allMemberIds) {
    if (memberId === "unattributed") continue;
    const label = memberNames.get(memberId) || memberId;
    const gem5h = sumCons(cons5h, memberId, "gemini-5h");
    const tp5h = sumCons(cons5h, memberId, "3p-5h");
    const gem7d = sumCons(cons7d, memberId, "gemini-weekly");
    const tp7d = sumCons(cons7d, memberId, "3p-weekly");
    const agyCalls5h = sumHb(hb5h, memberId, "antigravity");
    const ocCalls5h = sumHb(hb5h, memberId, "opencode");
    const lastTs = lastSeenOf(memberId);

    memberLines.push(
      `**${label}** — 5h消費: Gemini **-${fmtPct(gem5h)}** / 3P **-${fmtPct(tp5h)}** ` +
        `(週計: G -${fmtPct(gem7d)} / 3P -${fmtPct(tp7d)})\n` +
        `　推論(5h): AGY \`${agyCalls5h}\`回・OpenCode \`${ocCalls5h}\`回 ｜ 最終: ${discordRelTime(lastTs)}`,
    );
  }

  const unattrGem5h = sumCons(cons5h, "unattributed", "gemini-5h");
  const unattr3p5h = sumCons(cons5h, "unattributed", "3p-5h");
  if (unattrGem5h > 0.05 || unattr3p5h > 0.05) {
    memberLines.push(
      `*未帰属 (プラグイン未導入端末等)* — 5h: Gemini -${fmtPct(unattrGem5h)} / 3P -${fmtPct(unattr3p5h)}`,
    );
  }

  // 3. OpenCode auxiliary / separate-pool breakdown
  const ocModeLabel =
    config.opencode_pool_mode === "separate"
      ? "別枠集計モード（共通プール帰属対象外）"
      : "共通プール突合＋稼働補助表示";
  const ocLines = [`モード: \`${ocModeLabel}\``];
  for (const memberId of allMemberIds) {
    if (memberId === "unattributed") continue;
    const oc5h = sumHb(hb5h, memberId, "opencode");
    const oc7d = sumHb(hb7d, memberId, "opencode");
    const ocLast = lastSeenOf(memberId, "opencode");
    if (oc5h === 0 && oc7d === 0 && !ocLast) continue;
    const label = memberNames.get(memberId) || memberId;
    const ocDelta5h =
      sumCons(cons5h, memberId, "gemini-5h", "opencode") +
      sumCons(cons5h, memberId, "3p-5h", "opencode");
    ocLines.push(
      `・**${label}**: 5h \`${oc5h}\`回 / 7d \`${oc7d}\`回 (共通枠帰属: -${fmtPct(ocDelta5h)}) ｜ 最終: ${discordRelTime(ocLast)}`,
    );
  }
  if (ocLines.length === 1) {
    ocLines.push("OpenCode からの推論イベントはまだありません。");
  }

  const minRemaining = orderedSnaps.reduce(
    (min, s) => Math.min(min, Number(s.remaining_fraction) ?? 1),
    1,
  );
  const color = minRemaining < 0.15 ? 0xe74c3c : minRemaining < 0.4 ? 0xf39c12 : 0x2ecc71;

  return {
    embeds: [
      {
        title: "Antigravity / OpenCode ファミリー利用状況",
        color,
        fields: [
          {
            name: "共通プール残量",
            value: poolLines.join("\n").slice(0, 1024),
            inline: false,
          },
          {
            name: "メンバー別消費・稼働内訳",
            value: (memberLines.join("\n") || "記録なし").slice(0, 1024),
            inline: false,
          },
          {
            name: "OpenCode 稼働状況",
            value: ocLines.join("\n").slice(0, 1024),
            inline: false,
          },
        ],
        footer: {
          text: "Plugin Event-Driven + Cloudflare Tunnel",
        },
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
    // If message was deleted on Discord (404), recreate via POST below.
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
