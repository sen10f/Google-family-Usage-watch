import { Resvg } from "@resvg/resvg-js";

// Reading this as: dense devtools quota inspector panel for technical family members,
// with a quiet flat hairline-driven language, leaning toward the antfu UnoCSS token system.
// Dials: VARIANCE=2, MOTION=1, DENSITY=8.

const THEMES = {
  dark: {
    bgBase: "#111111",
    bgSecondary: "#1a1a1a",
    bgHeader: "#141414",
    borderBase: "#888888",
    borderAlpha: "0.16",
    borderStrongAlpha: "0.26",
    outlineColor: "#ffffff",
    outlineAlpha: "0.09",
    colorBase: "#e5e5e5",
    opFade: "0.55",
    opMute: "0.26",
    primary: "#7cbc71",
    warn: "#d8a657",
    danger: "#e06c75",
    chipBgAlpha: "0.11",
    chipBorderAlpha: "0.36",
    segAlpha: "0.84",
  },
  light: {
    bgBase: "#ffffff",
    bgSecondary: "#f3f3f3",
    bgHeader: "#fafafa",
    borderBase: "#888888",
    borderAlpha: "0.18",
    borderStrongAlpha: "0.28",
    outlineColor: "#000000",
    outlineAlpha: "0.08",
    colorBase: "#262626",
    opFade: "0.65",
    opMute: "0.32",
    primary: "#49833e",
    warn: "#b45309",
    danger: "#be123c",
    chipBgAlpha: "0.10",
    chipBorderAlpha: "0.34",
    segAlpha: "0.86",
  },
};

// Deterministic moderate-saturation cluster palette (no neon, no AI-purple reflex)
const USER_PALETTE = {
  dark: [
    "#7cbc71", // Sage green (antfu primary-300)
    "#58a6d8", // Muted sky
    "#d8a657", // Warm ochre
    "#4db6ac", // Muted teal
    "#d97c6c", // Terracotta
    "#8b95c9", // Slate indigo
  ],
  light: [
    "#396831",
    "#1d6fa5",
    "#9a6715",
    "#1f7a70",
    "#a84636",
    "#4c5696",
  ],
};

const BUCKET_META = {
  "gemini-5h": { family: "Gemini", windowTag: "5h" },
  "gemini-weekly": { family: "Gemini", windowTag: "7d" },
  "3p-5h": { family: "Claude / GPT", windowTag: "5h" },
  "3p-weekly": { family: "Claude / GPT", windowTag: "7d" },
};

const FONT_SANS = "'Noto Sans CJK JP', 'DejaVu Sans', sans-serif";
const FONT_MONO = "'DejaVu Sans Mono', 'Liberation Mono', 'Noto Sans Mono CJK JP', monospace";

function escapeXml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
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

function approxTextWidth(text, fontSize) {
  let w = 0;
  for (const ch of String(text)) {
    const code = ch.charCodeAt(0);
    if (code > 0x7f) w += fontSize * 1.0;
    else if (ch === " " || ch === "/" || ch === "." || ch === ":") w += fontSize * 0.34;
    else if (ch >= "A" && ch <= "Z") w += fontSize * 0.64;
    else w += fontSize * 0.54;
  }
  return w;
}

export function collectDashboardData(store, config, nowUnix = Math.round(Date.now() / 1000)) {
  const mode = config.dashboard_theme === "light" ? "light" : "dark";
  const palette = USER_PALETTE[mode];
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
    color: palette[i % palette.length],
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

    const meta = BUCKET_META[s.bucket_id] || {
      family: s.bucket_id,
      windowTag: s.window || "",
    };

    return {
      id: s.bucket_id,
      family: meta.family,
      windowTag: meta.windowTag,
      remaining_fraction: remFrac,
      remaining_pct: remFrac * 100,
      countdown: formatCompactCountdown(s.reset_time, nowUnix),
      shares,
    };
  });

  return { mode, members, buckets, nowUnix };
}

export function renderDashboardSvg(data) {
  const mode = data.mode === "light" ? "light" : "dark";
  const t = THEMES[mode];
  const palette = USER_PALETTE[mode];

  const width = 860;
  const padX = 20;
  const topBarH = 44;
  const colHeadH = 26;
  const rowH = 62;
  const rowsCount = Math.max(1, data.buckets.length);
  const height = topBarH + colHeadH + rowsCount * rowH + 6;

  // Concentric radius scale: outer panel rx=8, inner chips/bars rx=4 / rx=3
  const defs = [
    `<clipPath id="panel-clip"><rect x="0" y="0" width="${width}" height="${height}" rx="8"/></clipPath>`,
  ];
  const body = [];

  // Base surface + header strip
  body.push(
    `<g clip-path="url(#panel-clip)">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${t.bgBase}"/>`,
    `<rect x="0" y="0" width="${width}" height="${topBarH}" fill="${t.bgHeader}"/>`,
    `<line x1="0" y1="${topBarH}" x2="${width}" y2="${topBarH}" stroke="${t.borderBase}" stroke-opacity="${t.borderAlpha}" stroke-width="1"/>`,
  );

  // Header left: quiet title + semantic micro chip
  body.push(
    `<text x="${padX}" y="27" fill="${t.colorBase}" font-family="${FONT_SANS}" font-size="14" font-weight="700">Family Quota</text>`,
    `<rect x="${padX + 98}" y="14" width="52" height="18" rx="4" fill="${t.primary}" fill-opacity="${t.chipBgAlpha}" stroke="${t.primary}" stroke-opacity="${t.chipBorderAlpha}" stroke-width="1"/>`,
    `<text x="${padX + 124}" y="26" text-anchor="middle" fill="${t.primary}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.5">SHARED</text>`,
  );

  // Header right: tinted semantic member chips (no decorative dots)
  let chipRightX = width - padX;
  const normalizedMembers = (data.members || []).map((m, idx) => ({
    ...m,
    color: m.color || palette[idx % palette.length],
  }));
  for (let i = normalizedMembers.length - 1; i >= 0; i--) {
    const m = normalizedMembers[i];
    const textW = approxTextWidth(m.name, 11.5);
    const chipW = Math.round(textW + 18);
    chipRightX -= chipW;
    if (chipRightX < 200) break;
    body.push(
      `<rect x="${chipRightX}" y="12" width="${chipW}" height="20" rx="4" fill="${m.color}" fill-opacity="${t.chipBgAlpha}" stroke="${m.color}" stroke-opacity="${t.chipBorderAlpha}" stroke-width="1"/>`,
      `<text x="${chipRightX + chipW / 2}" y="25.5" text-anchor="middle" fill="${m.color}" font-family="${FONT_SANS}" font-size="11.5" font-weight="700">${escapeXml(m.name)}</text>`,
    );
    chipRightX -= 6;
  }

  // Column layout coordinates
  const colBucketX = padX;
  const colRemX = 204;
  const colRemW = 186;
  const colShareX = 418;
  const colShareW = width - padX - colShareX;

  // Column header strip
  const headY = topBarH + 17;
  body.push(
    `<text x="${colBucketX}" y="${headY}" fill="${t.colorBase}" fill-opacity="${t.opMute}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.6">BUCKET</text>`,
    `<text x="${colRemX}" y="${headY}" fill="${t.colorBase}" fill-opacity="${t.opMute}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.6">REMAINING</text>`,
    `<text x="${colShareX}" y="${headY}" fill="${t.colorBase}" fill-opacity="${t.opMute}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.6">USER SHARE</text>`,
    `<line x1="0" y1="${topBarH + colHeadH}" x2="${width}" y2="${topBarH + colHeadH}" stroke="${t.borderBase}" stroke-opacity="${t.borderAlpha}" stroke-width="1"/>`,
  );

  if (data.buckets.length === 0) {
    body.push(
      `<text x="${padX}" y="${topBarH + colHeadH + 36}" fill="${t.colorBase}" fill-opacity="${t.opFade}" font-family="${FONT_SANS}" font-size="13">クォータ情報を取得中...</text>`,
    );
  }

  data.buckets.forEach((b, idx) => {
    const rowY = topBarH + colHeadH + idx * rowH;
    if (idx > 0) {
      body.push(
        `<line x1="${padX}" y1="${rowY}" x2="${width - padX}" y2="${rowY}" stroke="${t.borderBase}" stroke-opacity="${t.borderAlpha}" stroke-width="1"/>`,
      );
    }

    const familyLabel = b.family || b.label || b.id;
    const winTag = b.windowTag || "";

    // Col 1: Bucket family + micro window badge
    body.push(
      `<text x="${colBucketX}" y="${rowY + 27}" fill="${t.colorBase}" font-family="${FONT_SANS}" font-size="13.5" font-weight="700">${escapeXml(familyLabel)}</text>`,
    );
    if (winTag) {
      const famW = approxTextWidth(familyLabel, 13.5);
      const tagW = Math.max(26, Math.round(approxTextWidth(winTag, 10.5) + 12));
      const tagX = colBucketX + famW + 8;
      body.push(
        `<rect x="${tagX}" y="${rowY + 14}" width="${tagW}" height="17" rx="3" fill="${t.bgSecondary}" stroke="${t.borderBase}" stroke-opacity="${t.borderStrongAlpha}" stroke-width="1"/>`,
        `<text x="${tagX + tagW / 2}" y="${rowY + 26}" text-anchor="middle" fill="${t.colorBase}" fill-opacity="${t.opFade}" font-family="${FONT_MONO}" font-size="10.5">${escapeXml(winTag)}</text>`,
      );
    }
    if (b.countdown) {
      body.push(
        `<text x="${colBucketX}" y="${rowY + 46}" fill="${t.colorBase}" fill-opacity="${t.opFade}" font-family="${FONT_MONO}" font-size="11">reset ${escapeXml(b.countdown)}</text>`,
      );
    }

    // Col 2: Remaining tabular mono percentage + sleek hairline meter
    const statusColor =
      b.remaining_fraction < 0.15
        ? t.danger
        : b.remaining_fraction < 0.4
          ? t.warn
          : t.primary;
    const pctColor = b.remaining_fraction < 0.4 ? statusColor : t.colorBase;

    body.push(
      `<text x="${colRemX}" y="${rowY + 27}" fill="${pctColor}" font-family="${FONT_MONO}" font-size="13.5" font-weight="700">${b.remaining_pct.toFixed(1)}%</text>`,
    );

    const remBarY = rowY + 38;
    const remBarH = 7;
    const clipRemId = `clip-rem-${idx}`;
    defs.push(
      `<clipPath id="${clipRemId}"><rect x="${colRemX}" y="${remBarY}" width="${colRemW}" height="${remBarH}" rx="2.5"/></clipPath>`,
    );
    const remFillW = Math.max(0, Math.round(b.remaining_fraction * colRemW));
    body.push(
      `<rect x="${colRemX}" y="${remBarY}" width="${colRemW}" height="${remBarH}" rx="2.5" fill="${t.bgSecondary}" stroke="${t.borderBase}" stroke-opacity="${t.borderAlpha}" stroke-width="1"/>`,
    );
    if (remFillW > 0) {
      body.push(
        `<rect x="${colRemX}" y="${remBarY}" width="${remFillW}" height="${remBarH}" fill="${statusColor}" fill-opacity="${t.segAlpha}" clip-path="url(#${clipRemId})"/>`,
      );
    }

    // Col 3: User Share 100% stacked proportion bar + compact mono breakdown
    const shareBarY = rowY + 14;
    const shareBarH = 14;
    const clipShareId = `clip-share-${idx}`;
    defs.push(
      `<clipPath id="${clipShareId}"><rect x="${colShareX}" y="${shareBarY}" width="${colShareW}" height="${shareBarH}" rx="3"/></clipPath>`,
    );
    body.push(
      `<rect x="${colShareX}" y="${shareBarY}" width="${colShareW}" height="${shareBarH}" rx="3" fill="${t.bgSecondary}" stroke="${t.borderBase}" stroke-opacity="${t.borderAlpha}" stroke-width="1"/>`,
    );

    if (!b.shares || b.shares.length === 0) {
      body.push(
        `<text x="${colShareX}" y="${rowY + 46}" fill="${t.colorBase}" fill-opacity="${t.opMute}" font-family="${FONT_MONO}" font-size="11">no recorded usage</text>`,
      );
    } else {
      let curX = colShareX;
      b.shares.forEach((s, sIdx) => {
        const sColor = s.color || palette[sIdx % palette.length];
        const isLast = sIdx === b.shares.length - 1;
        const segW = isLast
          ? colShareX + colShareW - curX
          : Math.max(3, Math.round(s.fraction * colShareW));
        body.push(
          `<rect x="${curX}" y="${shareBarY}" width="${segW}" height="${shareBarH}" fill="${sColor}" fill-opacity="${t.segAlpha}" clip-path="url(#${clipShareId})"/>`,
        );
        if (sIdx > 0) {
          body.push(
            `<line x1="${curX}" y1="${shareBarY}" x2="${curX}" y2="${shareBarY + shareBarH}" stroke="${t.bgBase}" stroke-width="1.5" clip-path="url(#${clipShareId})"/>`,
          );
        }
        curX += segW;
      });

      // Breakdown row: vertical hairline swatch + name (opFade) + mono % (tinted)
      let cursorX = colShareX;
      const metaY = rowY + 46;
      b.shares.forEach((s, sIdx) => {
        const sColor = s.color || palette[sIdx % palette.length];
        const pctStr = `${s.pct.toFixed(1)}%`;
        const nameW = approxTextWidth(s.name, 11.5);
        const pctW = approxTextWidth(pctStr, 11.5);
        const itemW = 8 + nameW + 5 + pctW + 16;
        if (cursorX + itemW > colShareX + colShareW + 12) return;

        body.push(
          `<rect x="${cursorX}" y="${metaY - 9}" width="3" height="10" rx="1" fill="${sColor}"/>`,
          `<text x="${cursorX + 7}" y="${metaY}" fill="${t.colorBase}" fill-opacity="${t.opFade}" font-family="${FONT_SANS}" font-size="11.5">${escapeXml(s.name)}</text>`,
          `<text x="${cursorX + 7 + nameW + 5}" y="${metaY}" fill="${sColor}" font-family="${FONT_MONO}" font-size="11.5" font-weight="700">${pctStr}</text>`,
        );
        cursorX += itemW;
      });
    }
  });

  // Subtle img-outline (1px inside edge, pure white/10 in dark, pure black/10 in light)
  body.push(
    `</g>`,
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" rx="7.5" fill="none" stroke="${t.outlineColor}" stroke-opacity="${t.outlineAlpha}" stroke-width="1"/>`,
  );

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
    fitTo: { mode: "width", value: 1500 },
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
  // Moderate antfu-style status strip color
  const color = minRemaining < 0.15 ? 0xe06c75 : minRemaining < 0.4 ? 0xd8a657 : 0x49833e;

  return {
    embeds: [
      {
        description: `updated <t:${nowUnix}:R>`,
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
