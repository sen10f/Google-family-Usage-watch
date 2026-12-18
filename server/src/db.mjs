import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";

export function openDatabase(dbPath) {
  if (dbPath !== ":memory:") {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 5000");

  db.exec(`
    CREATE TABLE IF NOT EXISTS heartbeats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      received_unix INTEGER NOT NULL,
      event_unix INTEGER NOT NULL,
      member_id TEXT NOT NULL,
      client TEXT NOT NULL CHECK (client IN ('antigravity', 'opencode')),
      bucket_hint TEXT NOT NULL CHECK (bucket_hint IN ('gemini', '3p', 'unknown')),
      invocation_count INTEGER NOT NULL CHECK (invocation_count >= 1),
      poll_cycle_id INTEGER DEFAULT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_heartbeats_unconsumed
      ON heartbeats (poll_cycle_id, received_unix);
    CREATE INDEX IF NOT EXISTS idx_heartbeats_member_event
      ON heartbeats (member_id, client, event_unix);

    CREATE TABLE IF NOT EXISTS quota_snapshots (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      sampled_unix INTEGER NOT NULL,
      bucket_id TEXT NOT NULL,
      window TEXT NOT NULL,
      remaining_fraction REAL NOT NULL,
      reset_time TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_quota_snapshots_bucket
      ON quota_snapshots (bucket_id, id DESC);

    CREATE TABLE IF NOT EXISTS consumption_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      cycle_id INTEGER NOT NULL,
      logged_unix INTEGER NOT NULL,
      window_start_unix INTEGER NOT NULL,
      window_end_unix INTEGER NOT NULL,
      bucket_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      client TEXT NOT NULL,
      delta_pct REAL NOT NULL,
      invocation_count INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_consumption_bucket_time
      ON consumption_logs (bucket_id, logged_unix);
    CREATE INDEX IF NOT EXISTS idx_consumption_member_time
      ON consumption_logs (member_id, client, logged_unix);

    CREATE TABLE IF NOT EXISTS kv_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  const insertHeartbeatStmt = db.prepare(`
    INSERT INTO heartbeats (received_unix, event_unix, member_id, client, bucket_hint, invocation_count)
    VALUES (@received_unix, @event_unix, @member_id, @client, @bucket_hint, @invocation_count)
  `);

  const getKvStmt = db.prepare(`SELECT value FROM kv_state WHERE key = ?`);
  const setKvStmt = db.prepare(`
    INSERT INTO kv_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);

  const latestSnapshotByBucketStmt = db.prepare(`
    SELECT id, cycle_id, sampled_unix, bucket_id, window, remaining_fraction, reset_time
    FROM quota_snapshots
    WHERE bucket_id = ?
    ORDER BY id DESC
    LIMIT 1
  `);

  const allLatestSnapshotsStmt = db.prepare(`
    SELECT q.bucket_id, q.window, q.remaining_fraction, q.reset_time, q.sampled_unix
    FROM quota_snapshots q
    INNER JOIN (
      SELECT bucket_id, MAX(id) AS max_id
      FROM quota_snapshots
      GROUP BY bucket_id
    ) latest ON q.id = latest.max_id
    ORDER BY q.bucket_id ASC
  `);

  const insertSnapshotStmt = db.prepare(`
    INSERT INTO quota_snapshots (cycle_id, sampled_unix, bucket_id, window, remaining_fraction, reset_time)
    VALUES (@cycle_id, @sampled_unix, @bucket_id, @window, @remaining_fraction, @reset_time)
  `);

  const unconsumedHeartbeatsStmt = db.prepare(`
    SELECT id, received_unix, event_unix, member_id, client, bucket_hint, invocation_count
    FROM heartbeats
    WHERE poll_cycle_id IS NULL
    ORDER BY id ASC
  `);

  const graceHeartbeatsStmt = db.prepare(`
    SELECT id, received_unix, event_unix, member_id, client, bucket_hint, invocation_count
    FROM heartbeats
    WHERE received_unix >= ? AND received_unix <= ?
    ORDER BY id ASC
  `);

  const markHeartbeatsConsumedStmt = db.prepare(`
    UPDATE heartbeats
    SET poll_cycle_id = ?
    WHERE poll_cycle_id IS NULL AND id <= ?
  `);

  const insertConsumptionStmt = db.prepare(`
    INSERT INTO consumption_logs (
      cycle_id, logged_unix, window_start_unix, window_end_unix,
      bucket_id, member_id, client, delta_pct, invocation_count
    ) VALUES (
      @cycle_id, @logged_unix, @window_start_unix, @window_end_unix,
      @bucket_id, @member_id, @client, @delta_pct, @invocation_count
    )
  `);

  const consumptionSinceStmt = db.prepare(`
    SELECT bucket_id, member_id, client,
           SUM(delta_pct) AS total_delta_pct,
           SUM(invocation_count) AS attributed_invocations
    FROM consumption_logs
    WHERE logged_unix >= ?
    GROUP BY bucket_id, member_id, client
  `);

  const heartbeatStatsSinceStmt = db.prepare(`
    SELECT member_id, client, bucket_hint,
           SUM(invocation_count) AS invocations,
           MAX(event_unix) AS last_event_unix
    FROM heartbeats
    WHERE event_unix >= ?
    GROUP BY member_id, client, bucket_hint
  `);

  const lastActiveByMemberClientStmt = db.prepare(`
    SELECT member_id, client,
           SUM(invocation_count) AS total_invocations,
           MAX(event_unix) AS last_event_unix
    FROM heartbeats
    GROUP BY member_id, client
  `);

  return {
    db,
    close: () => db.close(),
    insertHeartbeat: (row) => insertHeartbeatStmt.run(row),
    getKv: (key) => {
      const r = getKvStmt.get(key);
      return r ? r.value : null;
    },
    setKv: (key, value) => setKvStmt.run(key, String(value)),
    getLatestSnapshot: (bucketId) => latestSnapshotByBucketStmt.get(bucketId) || null,
    getAllLatestSnapshots: () => allLatestSnapshotsStmt.all(),
    insertSnapshot: (row) => insertSnapshotStmt.run(row),
    getUnconsumedHeartbeats: () => unconsumedHeartbeatsStmt.all(),
    getGraceHeartbeats: (fromUnix, toUnix) => graceHeartbeatsStmt.all(fromUnix, toUnix),
    markHeartbeatsConsumed: (cycleId, maxId) => markHeartbeatsConsumedStmt.run(cycleId, maxId),
    insertConsumption: (row) => insertConsumptionStmt.run(row),
    getConsumptionSince: (sinceUnix) => consumptionSinceStmt.all(sinceUnix),
    getHeartbeatStatsSince: (sinceUnix) => heartbeatStatsSinceStmt.all(sinceUnix),
    getLastActiveByMemberClient: () => lastActiveByMemberClientStmt.all(),
  };
}
