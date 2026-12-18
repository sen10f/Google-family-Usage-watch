import { Resvg } from "@resvg/resvg-js";

// Single-bar 100%-total-pool dashboard.
// Strict visual rules:
// - Zero rounded corners (0px everywhere).
// - 100% achromatic neutral backgrounds, borders, and typography.
// - Vivid high-saturation colors ONLY inside the user consumption gauge segments.

const USER_VIVID = [
  "#00e5ff", // Vivid Cyan
  "#ffbe0b", // Vivid Yellow
  "#ff2e7e", // Vivid Magenta
  "#00e676", // Vivid Green
  "#ff6d00", // Vivid Orange
  "#2979ff", // Vivid Blue
];

const BUCKET_META = {
  "gemini-5h": { family: "Gemini", windowTag: "5h" },
  "gemini-weekly": { family: "Gemini", windowTag: "7d" },
  "3p-5h": { family: "Claude / GPT", windowTag: "5h" },
  "3p-weekly": { family: "Claude / GPT", windowTag: "7d" },
};

const FONT_SANS = "'Noto Sans CJK JP', 'DejaVu Sans', sans-serif";
const FONT_MONO = "'Noto Sans Mono CJK JP', 'DejaVu Sans Mono', monospace";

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
    const c = ch.charCodeAt(0);
    if (c > 0x7f) w += fontSize * 1.0;
    else if (ch === " ") w += fontSize * 0.27;
    else if ("/.:%".includes(ch)) w += fontSize * 0.36;
    else if (ch >= "A" && ch <= "Z") w += fontSize * 0.6;
    else w += fontSize * 0.52;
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
    color: USER_VIVID[i % USER_VIVID.length],
  }));
  const nameById = new Map(members.map((m) => [m.id, m.name]));

  const buckets = orderedSnaps.map((s) => {
    const remFrac = Math.max(0, Math.min(1, Number(s.remaining_fraction) || 0));
    const remPct = remFrac * 100;
    const rows = bucketRowsMap.get(s.bucket_id) || [];
    const deltaMap = new Map();
    for (const r of rows) {
      const d = Math.max(0, Number(r.total_delta_pct) || 0);
      if (d <= 0 || r.member_id === "unattributed") continue;
      deltaMap.set(r.member_id, (deltaMap.get(r.member_id) || 0) + d);
    }

    const users = [];
    for (const id of memberIds) {
      const poolPct = deltaMap.get(id) || 0;
      if (poolPct <= 0) continue;
      users.push({
        id,
        name: nameById.get(id),
        pool_pct: poolPct,
      });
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
      remaining_pct: remPct,
      countdown: formatCompactCountdown(s.reset_time, nowUnix),
      users,
    };
  });

  return { members, buckets, nowUnix };
}

export function renderDashboardSvg(data) {
  const bgBase = "#111111";
  const bgHeader = "#161616";
  const bgTrack = "#1d1d1d";
  const bgUntracked = "#3b3b3b";
  const border = "#2a2a2a";
  const borderOuter = "#363636";
  const textPrimary = "#ededed";
  const textSecondary = "#9a9a9a";
  const textMuted = "#5c5c5c";

  const buckets = data.buckets || [];
  const members = data.members || [];

  const width = 860;
  const padX = 20;
  const topBarH = 42;
  const colHeadH = 26;
  const rowH = 72;
  const rowsCount = Math.max(1, buckets.length);
  const height = topBarH + colHeadH + rowsCount * rowH;

  const colBucketX = padX;
  const barX = 216;
  const barW = width - padX - barX;

  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect x="0" y="0" width="${width}" height="${height}" fill="${bgBase}"/>`,
    `<rect x="0" y="0" width="${width}" height="${topBarH}" fill="${bgHeader}"/>`,
    `<line x1="0" y1="${topBarH}" x2="${width}" y2="${topBarH}" stroke="${border}" stroke-width="1"/>`,
    `<text x="${padX}" y="26" fill="${textPrimary}" font-family="${FONT_SANS}" font-size="14" font-weight="700">Family Quota</text>`,
    `<text x="${width - padX}" y="26" text-anchor="end" fill="${textSecondary}" font-family="${FONT_MONO}" font-size="11">100% = total pool</text>`,
  ];

  const headY = topBarH + 17;
  out.push(
    `<text x="${colBucketX}" y="${headY}" fill="${textMuted}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.8">BUCKET</text>`,
    `<text x="${barX}" y="${headY}" fill="${textMuted}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.8">CONSUMED BY USER (% OF TOTAL QUOTA)</text>`,
    `<text x="${barX + barW}" y="${headY}" text-anchor="end" fill="${textMuted}" font-family="${FONT_MONO}" font-size="10" font-weight="700" letter-spacing="0.8">REMAINING</text>`,
    `<line x1="0" y1="${topBarH + colHeadH}" x2="${width}" y2="${topBarH + colHeadH}" stroke="${border}" stroke-width="1"/>`,
  );

  if (buckets.length === 0) {
    out.push(
      `<text x="${padX}" y="${topBarH + colHeadH + 40}" fill="${textSecondary}" font-family="${FONT_SANS}" font-size="13">クォータ情報を取得中...</text>`,
    );
  }

  const colorMap = new Map(members.map((m, i) => [m.id, USER_VIVID[i % USER_VIVID.length]]));

  buckets.forEach((b, idx) => {
    const rowY = topBarH + colHeadH + idx * rowH;
    if (idx > 0) {
      out.push(
        `<line x1="0" y1="${rowY}" x2="${width}" y2="${rowY}" stroke="${border}" stroke-width="1"/>`,
      );
    }

    const familyLabel = b.family || b.label || b.id;
    const winTag = b.windowTag || "";

    out.push(
      `<text x="${colBucketX}" y="${rowY + 29}" fill="${textPrimary}" font-family="${FONT_SANS}" font-size="13.5" font-weight="700">${escapeXml(familyLabel)}</text>`,
    );
    if (winTag) {
      const famW = approxTextWidth(familyLabel, 13.5);
      const tagW = Math.max(26, Math.round(approxTextWidth(winTag, 10.5) + 12));
      const tagX = colBucketX + famW + 8;
      out.push(
        `<rect x="${tagX}" y="${rowY + 16}" width="${tagW}" height="17" fill="${bgTrack}" stroke="${borderOuter}" stroke-width="1"/>`,
        `<text x="${tagX + tagW / 2}" y="${rowY + 28}" text-anchor="middle" fill="${textSecondary}" font-family="${FONT_MONO}" font-size="10.5">${escapeXml(winTag)}</text>`,
      );
    }
    if (b.countdown) {
      out.push(
        `<text x="${colBucketX}" y="${rowY + 52}" fill="${textSecondary}" font-family="${FONT_MONO}" font-size="11">reset ${escapeXml(b.countdown)}</text>`,
      );
    }

    const remPct = Number.isFinite(b.remaining_pct)
      ? b.remaining_pct
      : (Number(b.remaining_fraction) || 0) * 100;
    const totalUsedPct = Math.max(0, Math.min(100, 100 - remPct));
    const userList = b.users || [];
    const rawUserSum = userList.reduce((acc, u) => acc + (Number(u.pool_pct) || 0), 0);
    const scale = rawUserSum > totalUsedPct && rawUserSum > 0 ? totalUsedPct / rawUserSum : 1;

    const segments = userList
      .map((u, uIdx) => ({
        id: u.id,
        name: u.name,
        pct: (Number(u.pool_pct) || 0) * scale,
        fill: colorMap.get(u.id) || USER_VIVID[uIdx % USER_VIVID.length],
      }))
      .filter((s) => s.pct > 0.01);

    const trackedSum = segments.reduce((acc, s) => acc + s.pct, 0);
    const untrackedPct = Math.max(0, totalUsedPct - trackedSum);

    const barY = rowY + 14;
    const barH = 22;

    out.push(
      `<rect x="${barX}" y="${barY}" width="${barW}" height="${barH}" fill="${bgTrack}" stroke="${borderOuter}" stroke-width="1"/>`,
    );
    for (const tick of [0.25, 0.5, 0.75]) {
      const tx = Math.round(barX + barW * tick);
      out.push(
        `<line x1="${tx}" y1="${barY}" x2="${tx}" y2="${barY + barH}" stroke="${border}" stroke-width="1"/>`,
      );
    }

    let curX = barX;
    segments.forEach((s, sIdx) => {
      const segW = Math.max(2, Math.round((s.pct / 100) * barW));
      const clampedW = Math.min(segW, barX + barW - curX);
      if (clampedW <= 0) return;
      out.push(
        `<rect x="${curX}" y="${barY}" width="${clampedW}" height="${barH}" fill="${s.fill}"/>`,
      );
      if (sIdx > 0) {
        out.push(
          `<line x1="${curX}" y1="${barY}" x2="${curX}" y2="${barY + barH}" stroke="${bgBase}" stroke-width="1.5"/>`,
        );
      }
      const inlineTxt = `${s.name} ${s.pct.toFixed(1)}%`;
      const inlineW = approxTextWidth(inlineTxt, 11);
      if (clampedW >= inlineW + 12) {
        const ink = s.fill === "#ff2e7e" || s.fill === "#2979ff" ? "#f5f5f5" : "#0d0d0d";
        out.push(
          `<text x="${curX + clampedW / 2}" y="${barY + 15}" text-anchor="middle" fill="${ink}" font-family="${FONT_SANS}" font-size="11" font-weight="700">${escapeXml(inlineTxt)}</text>`,
        );
      }
      curX += clampedW;
    });

    if (untrackedPct >= 0.2 && curX < barX + barW) {
      const uW = Math.min(
        Math.max(2, Math.round((untrackedPct / 100) * barW)),
        barX + barW - curX,
      );
      if (uW > 0) {
        if (segments.length > 0) {
          out.push(
            `<line x1="${curX}" y1="${barY}" x2="${curX}" y2="${barY + barH}" stroke="${bgBase}" stroke-width="1.5"/>`,
          );
        }
        out.push(
          `<rect x="${curX}" y="${barY}" width="${uW}" height="${barH}" fill="${bgUntracked}"/>`,
        );
        curX += uW;
      }
    }

    const labelY = rowY + 54;
    let lx = barX;
    if (segments.length === 0 && untrackedPct < 0.2) {
      out.push(
        `<text x="${lx}" y="${labelY}" fill="${textMuted}" font-family="${FONT_MONO}" font-size="11">used 0.0%</text>`,
      );
    } else {
      segments.forEach((s, sIdx) => {
        if (sIdx > 0) {
          out.push(
            `<text x="${lx}" y="${labelY}" fill="${textMuted}" font-family="${FONT_MONO}" font-size="11">/</text>`,
          );
          lx += 13;
        }
        const pctStr = `${s.pct.toFixed(1)}%`;
        const nw = approxTextWidth(s.name, 11.5);
        const pw = approxTextWidth(pctStr, 11.5) + 4;
        out.push(
          `<text x="${lx}" y="${labelY}" fill="${textSecondary}" font-family="${FONT_SANS}" font-size="11.5">${escapeXml(s.name)}</text>`,
          `<text x="${lx + nw + 5}" y="${labelY}" fill="${textPrimary}" font-family="${FONT_MONO}" font-size="11.5" font-weight="700">${pctStr}</text>`,
        );
        lx += nw + 5 + pw + 9;
      });
      if (untrackedPct >= 0.2) {
        if (segments.length > 0) {
          out.push(
            `<text x="${lx}" y="${labelY}" fill="${textMuted}" font-family="${FONT_MONO}" font-size="11">/</text>`,
          );
          lx += 13;
        }
        const uStr = `${untrackedPct.toFixed(1)}%`;
        const uw = approxTextWidth("未計測", 11.5);
        out.push(
          `<text x="${lx}" y="${labelY}" fill="${textMuted}" font-family="${FONT_SANS}" font-size="11.5">未計測</text>`,
          `<text x="${lx + uw + 5}" y="${labelY}" fill="${textSecondary}" font-family="${FONT_MONO}" font-size="11.5">${uStr}</text>`,
        );
      }
    }

    out.push(
      `<text x="${barX + barW}" y="${labelY}" text-anchor="end" fill="${textSecondary}" font-family="${FONT_SANS}" font-size="11.5">残 <tspan fill="${textPrimary}" font-family="${FONT_MONO}" font-size="12.5" font-weight="700">${remPct.toFixed(1)}%</tspan></text>`,
    );
  });

  out.push(
    `<rect x="0.5" y="0.5" width="${width - 1}" height="${height - 1}" fill="none" stroke="${borderOuter}" stroke-width="1"/>`,
    `</svg>`,
  );
  return out.join("");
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
  // Neutral achromatic Discord Embed accent strip (#2b2d31) so zero chromatic color appears outside gauges
  return {
    embeds: [
      {
        description: `updated <t:${nowUnix}:R>`,
        color: 0x2b2d31,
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
