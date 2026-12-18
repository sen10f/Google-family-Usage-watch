import { Resvg } from "@resvg/resvg-js";

const USER_COLORS = [
  "#38bdf8", // Sky Cyan
  "#fbbf24", // Amber
  "#c084fc", // Purple
  "#34d399", // Emerald
  "#fb7185", // Rose
  "#818cf8", // Indigo
];

const BUCKET_LABELS = {
  "gemini-5h": "Gemini 5h",
  "gemini-weekly": "Gemini Weekly",
  "3p-5h": "Claude / GPT 5h",
  "3p-weekly": "Claude / GPT Weekly",
};

const FONT_FAMILY = "'Noto Sans CJK JP', 'Noto Sans', sans-serif";

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatCountdown(resetIso, nowUnix) {
  if (!resetIso) return "";
  const resetSec = Math.round(Date.parse(String(resetIso)) / 1000);
  if (!Number.isFinite(resetSec)) return "";
  const diff = Math.max(0, resetSec - nowUnix);
  const days = Math.floor(diff / 86400);
  const hours = Math.floor((diff % 86400) / 3600);
  const mins = Math.floor((diff % 3600) / 60);
  if (days > 0) return `あと ${days}日${hours}時間`;
  if (hours > 0) return `あと ${hours}時間${String(mins).padStart(2, "0")}分`;
  return `あと ${mins}分`;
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

function healthColor(remFrac) {
  if (remFrac < 0.15) return "#ef4444";
  if (remFrac < 0.4) return "#f59e0b";
  return "#22c55e";
}

function approxTextWidth(text, fontSize) {
  let w = 0;
  for (const ch of String(text)) {
    // CJK / full-width characters ~ 1.0em, ASCII ~ 0.58em
    w += ch.charCodeAt(0) > 0x7f ? fontSize * 1.02 : fontSize * 0.58;
  }
  return w;
}

export function collectDashboardData(store, config, nowUnix = Math.round(Date.now() / 1000)) {
  const snapshots = store.getAllLatestSnapshots();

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
  const members = memberIds.map((id, i) => ({
    id,
    name: memberNames.get(id),
    color: USER_COLORS[i % USER_COLORS.length],
  }));
  const colorById = new Map(members.map((m) => [m.id, m.color]));
  const nameById = new Map(members.map((m) => [m.id, m.name]));

  const buckets = orderedSnaps.map((s) => {
    const remFrac = Math.max(0, Math.min(1, Number(s.remaining_fraction) || 0));
    const rows = bucketRowsMap.get(s.bucket_id) || [];
    const deltaMap = new Map();
    let totalUserDelta = 0;
    for (const r of rows) {
      const d = Math.max(0, Number(r.total_delta_pct) || 0);
      if (d <= 0 || r.member_id === "unattributed") continue;
      deltaMap.set(r.member_id, (deltaMap.get(r.member_id) || 0) + d);
      totalUserDelta += d;
    }

    const shares = [];
    if (totalUserDelta > 0.0001) {
      for (const id of memberIds) {
        const d = deltaMap.get(id) || 0;
        if (d <= 0) continue;
        shares.push({
          id,
          name: nameById.get(id),
          color: colorById.get(id),
          fraction: d / totalUserDelta,
          pct: (d / totalUserDelta) * 100,
        });
      }
    }

    return {
      id: s.bucket_id,
      label: BUCKET_LABELS[s.bucket_id] || s.bucket_id,
      remaining_fraction: remFrac,
      remaining_pct: remFrac * 100,
      countdown: formatCountdown(s.reset_time, nowUnix),
      shares,
    };
  });

  return { members, buckets, nowUnix };
}

export function renderDashboardSvg(data) {
  const width = 900;
  const padX = 28;
  const headerH = 68;
  const rowH = 108;
  const rowGap = 14;
  const rowsCount = Math.max(1, data.buckets.length);
  const height = headerH + rowsCount * rowH + (rowsCount - 1) * rowGap + 28;

  const defs = [];
  const body = [];

  // Card background
  body.push(
    `<rect x="0" y="0" width="${width}" height="${height}" rx="18" fill="#1e1f22"/>`,
    `<rect x="1" y="1" width="${width - 2}" height="${height - 2}" rx="17" fill="none" stroke="#2f3136" stroke-width="2"/>`,
  );

  // Header title
  body.push(
    `<text x="${padX}" y="42" fill="#f2f3f5" font-family="${FONT_FAMILY}" font-size="20" font-weight="700">ファミリー クォータ使用状況</text>`,
  );

  // Right-aligned user color legend in header
  let legendX = width - padX;
  for (let i = data.members.length - 1; i >= 0; i--) {
    const m = data.members[i];
    const labelW = approxTextWidth(m.name, 14);
    const itemW = 18 + labelW + 18;
    legendX -= itemW;
    if (legendX < 310) break;
    body.push(
      `<rect x="${legendX}" y="22" width="${itemW - 8}" height="28" rx="14" fill="#2b2d31"/>`,
      `<circle cx="${legendX + 14}" cy="36" r="6" fill="${m.color}"/>`,
      `<text x="${legendX + 26}" y="41" fill="#e3e5e8" font-family="${FONT_FAMILY}" font-size="14" font-weight="700">${escapeXml(m.name)}</text>`,
    );
  }

  if (data.buckets.length === 0) {
    body.push(
      `<text x="${padX}" y="${headerH + 54}" fill="#949ba4" font-family="${FONT_FAMILY}" font-size="16">クォータ残量を取得中...</text>`,
    );
  }

  const leftColX = padX + 20;
  const leftBarW = 240;
  const dividerX = leftColX + leftBarW + 26;
  const rightColX = dividerX + 26;
  const rightBarW = width - padX - 20 - rightColX;

  data.buckets.forEach((b, idx) => {
    const cardY = headerH + idx * (rowH + rowGap);
    const cardW = width - padX * 2;

    body.push(
      `<rect x="${padX}" y="${cardY}" width="${cardW}" height="${rowH}" rx="14" fill="#2b2d31"/>`,
      `<line x1="${dividerX}" y1="${cardY + 16}" x2="${dividerX}" y2="${cardY + rowH - 16}" stroke="#383a40" stroke-width="1.5"/>`,
    );

    // Left column: Bucket name, remaining %, countdown, battery bar
    body.push(
      `<text x="${leftColX}" y="${cardY + 30}" fill="#f2f3f5" font-family="${FONT_FAMILY}" font-size="16" font-weight="700">${escapeXml(b.label)}</text>`,
    );

    const remColor = healthColor(b.remaining_fraction);
    const remPctText = `残 ${b.remaining_pct.toFixed(1)}%`;
    body.push(
      `<text x="${leftColX}" y="${cardY + 56}" fill="${remColor}" font-family="${FONT_FAMILY}" font-size="15" font-weight="700">${remPctText}</text>`,
    );
    if (b.countdown) {
      body.push(
        `<text x="${leftColX + leftBarW}" y="${cardY + 56}" text-anchor="end" fill="#949ba4" font-family="${FONT_FAMILY}" font-size="13">${escapeXml(b.countdown)}</text>`,
      );
    }

    const leftBarY = cardY + 70;
    const leftBarH = 16;
    const clipLeftId = `clip-rem-${idx}`;
    defs.push(
      `<clipPath id="${clipLeftId}"><rect x="${leftColX}" y="${leftBarY}" width="${leftBarW}" height="${leftBarH}" rx="8"/></clipPath>`,
    );
    const fillW = Math.max(0, Math.round(b.remaining_fraction * leftBarW));
    body.push(
      `<rect x="${leftColX}" y="${leftBarY}" width="${leftBarW}" height="${leftBarH}" rx="8" fill="#1e1f22"/>`,
    );
    if (fillW > 0) {
      body.push(
        `<rect x="${leftColX}" y="${leftBarY}" width="${fillW}" height="${leftBarH}" fill="${remColor}" clip-path="url(#${clipLeftId})"/>`,
      );
    }

    // Right column: User usage proportion (100% stacked multi-color bar + clean labels)
    body.push(
      `<text x="${rightColX}" y="${cardY + 28}" fill="#b5bac1" font-family="${FONT_FAMILY}" font-size="13" font-weight="700">ユーザー使用割合</text>`,
    );

    const shareBarY = cardY + 40;
    const shareBarH = 26;
    const clipRightId = `clip-share-${idx}`;
    defs.push(
      `<clipPath id="${clipRightId}"><rect x="${rightColX}" y="${shareBarY}" width="${rightBarW}" height="${shareBarH}" rx="10"/></clipPath>`,
    );

    body.push(
      `<rect x="${rightColX}" y="${shareBarY}" width="${rightBarW}" height="${shareBarH}" rx="10" fill="#1e1f22"/>`,
    );

    if (b.shares.length === 0) {
      body.push(
        `<text x="${rightColX + rightBarW / 2}" y="${shareBarY + 18}" text-anchor="middle" fill="#6d6f78" font-family="${FONT_FAMILY}" font-size="13">この期間の消費記録なし</text>`,
      );
    } else {
      // Draw stacked segments across full rightBarW
      let curX = rightColX;
      b.shares.forEach((s, sIdx) => {
        const isLast = sIdx === b.shares.length - 1;
        const segW = isLast
          ? rightColX + rightBarW - curX
          : Math.max(4, Math.round(s.fraction * rightBarW));
        body.push(
          `<rect x="${curX}" y="${shareBarY}" width="${segW}" height="${shareBarH}" fill="${s.color}" clip-path="url(#${clipRightId})"/>`,
        );
        if (sIdx > 0) {
          body.push(
            `<line x1="${curX}" y1="${shareBarY}" x2="${curX}" y2="${shareBarY + shareBarH}" stroke="#1e1f22" stroke-width="2" clip-path="url(#${clipRightId})"/>`,
          );
        }
        const pctLabel = `${Math.round(s.pct)}%`;
        if (segW >= 46) {
          body.push(
            `<text x="${curX + segW / 2}" y="${shareBarY + 18}" text-anchor="middle" fill="#0f172a" font-family="${FONT_FAMILY}" font-size="13" font-weight="700">${pctLabel}</text>`,
          );
        }
        curX += segW;
      });

      // Bottom share labels (`● いさわ 60%   ● たろう 40%`)
      let labelCursorX = rightColX;
      const labelY = cardY + 90;
      for (const s of b.shares) {
        const txt = `${s.name} ${s.pct >= 10 ? Math.round(s.pct) : s.pct.toFixed(1)}%`;
        const w = 16 + approxTextWidth(txt, 13) + 18;
        if (labelCursorX + w > rightColX + rightBarW + 10) break;
        body.push(
          `<circle cx="${labelCursorX + 6}" cy="${labelY - 5}" r="5" fill="${s.color}"/>`,
          `<text x="${labelCursorX + 16}" y="${labelY}" fill="#dbdee1" font-family="${FONT_FAMILY}" font-size="13" font-weight="700">${escapeXml(txt)}</text>`,
        );
        labelCursorX += w;
      }
    }
  });

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<defs>${defs.join("")}</defs>`,
    body.join(""),
    `</svg>`,
  ].join("");
}

export function renderDashboardPng(data) {
  const svg = renderDashboardSvg(data);
  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: 1350 }, // 1.5x crisp HiDPI for mobile & desktop
    font: {
      loadSystemFonts: true,
      defaultFontFamily: "Noto Sans CJK JP",
    },
  });
  return resvg.render().asPng();
}

export function buildDashboardEmbed(store, config, nowUnix = Math.round(Date.now() / 1000)) {
  const data = collectDashboardData(store, config, nowUnix);
  const minRemaining = data.buckets.reduce(
    (min, b) => Math.min(min, Number(b.remaining_fraction) ?? 1),
    1,
  );
  const color = minRemaining < 0.15 ? 0xef4444 : minRemaining < 0.4 ? 0xf59e0b : 0x22c55e;

  return {
    embeds: [
      {
        description: `更新 <t:${nowUnix}:R>`,
        color,
        image: {
          url: "attachment://dashboard.png",
        },
      },
    ],
    attachments: [
      {
        id: 0,
        filename: "dashboard.png",
      },
    ],
  };
}

function buildMultipartForm(payloadJson, pngBuffer) {
  const form = new FormData();
  form.append("payload_json", JSON.stringify(payloadJson));
  form.append(
    "files[0]",
    new Blob([pngBuffer], { type: "image/png" }),
    "dashboard.png",
  );
  return form;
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

  const nowUnix = options.nowUnix ?? Math.round(Date.now() / 1000);
  const fetchImpl = options.fetchImpl || fetch;
  const data = collectDashboardData(store, config, nowUnix);
  const pngBuffer = renderDashboardPng(data);
  const payload = buildDashboardEmbed(store, config, nowUnix);
  const existingMessageId = store.getKv("discord_message_id");

  if (existingMessageId) {
    const patchUrl = buildWebhookEndpoint(webhookUrl, existingMessageId);
    const res = await fetchImpl(patchUrl, {
      method: "PATCH",
      body: buildMultipartForm(payload, pngBuffer),
      signal: AbortSignal.timeout(10_000),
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
    body: buildMultipartForm(payload, pngBuffer),
    signal: AbortSignal.timeout(10_000),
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
