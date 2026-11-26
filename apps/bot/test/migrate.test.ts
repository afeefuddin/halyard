import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

test("an old-schema database gets the new columns, backfilled events and the new index", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "halyard-mig-"));
  after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "old.db");
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE rollouts (id INTEGER PRIMARY KEY AUTOINCREMENT, flag TEXT NOT NULL, environment TEXT NOT NULL, plan_json TEXT NOT NULL, state TEXT NOT NULL,
    stage_index INTEGER NOT NULL DEFAULT -1, stage_started_at INTEGER, segment_id INTEGER, feature_id INTEGER, owner TEXT, created_by TEXT,
    slack_channel TEXT, slack_ts TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE events (id INTEGER PRIMARY KEY AUTOINCREMENT, user_id TEXT NOT NULL, flag TEXT NOT NULL, enabled INTEGER NOT NULL, variant TEXT, name TEXT NOT NULL, ok INTEGER NOT NULL, at INTEGER NOT NULL);
    CREATE INDEX events_flag_at ON events(flag, at);
    INSERT INTO events(user_id, flag, enabled, name, ok, at) VALUES ('u1', 'f', 1, 'request', 0, ${Date.now()});`);
  old.close();

  const { config } = await import("../src/config.js");
  (config as { dbPath: string }).dbPath = file;
  const { getDb } = await import("../src/store/db.js");
  const d = getDb();
  const cols = (t: string) => (d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  assert.ok(cols("rollouts").includes("rollback_pending"));
  assert.ok(cols("events").includes("environment"));
  const row = d.prepare("SELECT environment FROM events").get() as { environment: string };
  assert.equal(row.environment, config.flagsmith.defaultEnvironment.toLowerCase());
  const idx = d.prepare("PRAGMA index_info(events_flag_at)").all() as { name: string }[];
  assert.deepEqual(idx.map((c) => c.name), ["flag", "environment", "at"]);
  const { events } = await import("../src/store/repo.js");
  assert.equal(events.metrics("f").errors, 1, "pre-migration events still count");
});
