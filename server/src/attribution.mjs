export function bucketFamilyOf(bucketId) {
  const id = String(bucketId || "").toLowerCase();
  if (id.startsWith("gemini")) return "gemini";
  if (id.startsWith("3p")) return "3p";
  return "unknown";
}

function selectMatchingHeartbeats(candidates, family, opencodePoolMode) {
  const eligible = candidates.filter((hb) =>
    opencodePoolMode === "separate" ? hb.client === "antigravity" : true,
  );
  if (eligible.length === 0) return [];

  if (family === "gemini" || family === "3p") {
    const exact = eligible.filter((hb) => hb.bucket_hint === family);
    if (exact.length > 0) return exact;
    return eligible.filter((hb) => hb.bucket_hint === "unknown");
  }
  return eligible;
}

/**
 * Processes a polled set of quota buckets in a single atomic SQLite transaction,
 * attributing any decrease in remaining_fraction across matching heartbeats.
 */
export function processQuotaPoll(store, buckets, options = {}) {
  const nowUnix = options.nowUnix ?? Math.round(Date.now() / 1000);
  const graceSec = options.attributionGraceSec ?? 90;
  const opencodePoolMode = options.opencodePoolMode === "separate" ? "separate" : "shared";

  const tx = store.db.transaction(() => {
    const prevCycleRaw = store.getKv("poll_cycle_seq");
    const cycleId = (prevCycleRaw ? Number(prevCycleRaw) : 0) + 1;
    store.setKv("poll_cycle_seq", String(cycleId));

    const unconsumed = store.getUnconsumedHeartbeats();
    const graceCandidates = store.getGraceHeartbeats(nowUnix - graceSec, nowUnix);

    const attributedLogs = [];

    for (const b of buckets) {
      const prev = store.getLatestSnapshot(b.id);
      store.insertSnapshot({
        cycle_id: cycleId,
        sampled_unix: nowUnix,
        bucket_id: b.id,
        window: b.window || "unknown",
        remaining_fraction: Number(b.remaining_fraction),
        reset_time: String(b.reset_time || ""),
      });

      if (!prev) continue;

      const deltaPct = (Number(prev.remaining_fraction) - Number(b.remaining_fraction)) * 100;
      // Ignore resets/refills (deltaPct <= 0) and sub-epsilon float jitter.
      if (!(deltaPct > 0.00001)) continue;

      const family = bucketFamilyOf(b.id);
      let matched = selectMatchingHeartbeats(unconsumed, family, opencodePoolMode);
      if (matched.length === 0) {
        matched = selectMatchingHeartbeats(graceCandidates, family, opencodePoolMode);
      }

      if (matched.length === 0) {
        const row = {
          cycle_id: cycleId,
          logged_unix: nowUnix,
          window_start_unix: prev.sampled_unix,
          window_end_unix: nowUnix,
          bucket_id: b.id,
          member_id: "unattributed",
          client: "unknown",
          delta_pct: deltaPct,
          invocation_count: 0,
        };
        store.insertConsumption(row);
        attributedLogs.push(row);
        continue;
      }

      const grouped = new Map();
      let totalInvocations = 0;
      for (const hb of matched) {
        const count = Math.max(1, Number(hb.invocation_count) || 1);
        totalInvocations += count;
        const key = `${hb.member_id}\0${hb.client}`;
        const cur = grouped.get(key);
        if (cur) {
          cur.invocation_count += count;
        } else {
          grouped.set(key, {
            member_id: hb.member_id,
            client: hb.client,
            invocation_count: count,
          });
        }
      }

      for (const g of grouped.values()) {
        const share = deltaPct * (g.invocation_count / totalInvocations);
        const row = {
          cycle_id: cycleId,
          logged_unix: nowUnix,
          window_start_unix: prev.sampled_unix,
          window_end_unix: nowUnix,
          bucket_id: b.id,
          member_id: g.member_id,
          client: g.client,
          delta_pct: share,
          invocation_count: g.invocation_count,
        };
        store.insertConsumption(row);
        attributedLogs.push(row);
      }
    }

    if (unconsumed.length > 0) {
      const maxId = unconsumed[unconsumed.length - 1].id;
      store.markHeartbeatsConsumed(cycleId, maxId);
    }

    return { cycleId, attributedLogs };
  });

  return tx();
}
