import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { config } from "../config.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS rollouts (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  flag TEXT NOT NULL,
  environment TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  state TEXT NOT NULL,            -- starting|running|waiting|paused|completed|rolled_back|cancelled|failed
  stage_index INTEGER NOT NULL DEFAULT -1,
  stage_started_at INTEGER,
  segment_id INTEGER,
  feature_id INTEGER,
  rollback_pending TEXT,          -- JSON {actor, reason, at} while a requested rollback hasn't landed in Flagsmith
  owner TEXT,
  created_by TEXT,
  slack_channel TEXT,
  slack_ts TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS rollouts_flag ON rollouts(flag, environment);
CREATE UNIQUE INDEX IF NOT EXISTS rollouts_one_live ON rollouts(flag, environment)
  WHERE state IN ('starting','running','waiting','paused');

CREATE TABLE IF NOT EXISTS rollout_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  rollout_id INTEGER NOT NULL,
  type TEXT NOT NULL,             -- started|advanced|held|rolled_back|completed|cancelled|paused|adopted|reverted
  from_pct REAL,
  to_pct REAL,
  actor TEXT NOT NULL,
  reason TEXT,
  evidence_json TEXT,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS approvals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  summary TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',   -- pending|approved|rejected|cancelled|failed|done
  requested_by TEXT NOT NULL,
  decided_by TEXT,
  decided_at INTEGER,
  result TEXT,
  slack_channel TEXT,
  slack_ts TEXT,
  thread_ts TEXT,
  reminders INTEGER NOT NULL DEFAULT 0,
  last_reminded_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS decisions (
  flag TEXT PRIMARY KEY,
  decision TEXT NOT NULL,         -- approved|declined|snoozed
  until INTEGER,
  by_user TEXT NOT NULL,
  reason TEXT,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pr_reviews (
  pr_number INTEGER PRIMARY KEY,
  head_sha TEXT,
  score INTEGER,
  categories_json TEXT,
  commented INTEGER NOT NULL DEFAULT 0,
  comment_id INTEGER,
  feedback TEXT,                  -- up|down|not_needed
  reviewed_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS review_weights (
  category TEXT PRIMARY KEY,
  delta INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS activity_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT,
  summary TEXT NOT NULL,
  evidence_json TEXT,
  approval_id INTEGER,
  approved_by TEXT,
  at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id TEXT NOT NULL,
  flag TEXT NOT NULL,
  environment TEXT NOT NULL DEFAULT '',   -- lower-cased Flagsmith environment name
  enabled INTEGER NOT NULL,
  variant TEXT,
  name TEXT NOT NULL,             -- request|<success metric name>
  ok INTEGER NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_flag_at ON events(flag, environment, at);

CREATE TABLE IF NOT EXISTS threads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  thread_key TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS threads_key ON threads(thread_key, id);

CREATE TABLE IF NOT EXISTS alerts (
  key TEXT PRIMARY KEY,           -- dedupe key, e.g. drift:deleted:new_checkout
  first_seen INTEGER NOT NULL,
  last_seen INTEGER NOT NULL,
  resolved INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS identities (
  identifier TEXT PRIMARY KEY,    -- as the app sends it to Flagsmith, e.g. user-2
  name TEXT,                      -- display name, so people can ask about "Priya"
  traits_json TEXT NOT NULL,      -- the traits the app evaluates flags with
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS identities_name ON identities(name COLLATE NOCASE);
`;

/** Columns added after the first schema; applied to existing databases. */
const MIGRATIONS: [table: string, column: string, ddl: string][] = [
  ["rollouts", "rollback_pending", "ALTER TABLE rollouts ADD COLUMN rollback_pending TEXT"],
  ["events", "environment", "ALTER TABLE events ADD COLUMN environment TEXT NOT NULL DEFAULT ''"],
];

function migrate(d: DatabaseSync) {
  for (const [table, column, ddl] of MIGRATIONS) {
    const cols = d.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (cols.some((c) => c.name === column)) continue;
    d.exec(ddl);
    if (table === "events" && column === "environment") {
      // Events from before per-environment metrics belong to the default environment.
      d.prepare("UPDATE events SET environment = ? WHERE environment = ''").run(config.flagsmith.defaultEnvironment.toLowerCase());
      d.exec("DROP INDEX IF EXISTS events_flag_at"); // recreated below with the environment column
    }
  }
}

function init(d: DatabaseSync) {
  // tables first (CREATE TABLE IF NOT EXISTS won't add columns), then migrate, then indexes that use new columns
  d.exec(SCHEMA.replace(/CREATE (UNIQUE )?INDEX[\s\S]*?;/g, ""));
  migrate(d);
  d.exec((SCHEMA.match(/CREATE (UNIQUE )?INDEX[\s\S]*?;/g) ?? []).join("\n"));
}

let db: DatabaseSync | undefined;

export function getDb(): DatabaseSync {
  if (db) return db;
  const file = config.dbPath;
  if (file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
  db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
  init(db);
  return db;
}

/** For tests: use a fresh in-memory database. */
export function useMemoryDb(): DatabaseSync {
  db = new DatabaseSync(":memory:");
  init(db);
  return db;
}

export const now = () => Date.now();

export function kvGet(k: string): string | undefined {
  const row = getDb().prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined;
  return row?.v;
}
/** Set k only if it isn't set yet. Returns true if this call set it. */
export function kvClaim(k: string, v: string): boolean {
  return Number(getDb().prepare("INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO NOTHING").run(k, v).changes) === 1;
}
export function kvSet(k: string, v: string) {
  getDb().prepare("INSERT INTO kv(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
}
