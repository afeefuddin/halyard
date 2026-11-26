import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { useMemoryDb } from "../src/store/db.js";
import { activity, approvals, events, rollouts } from "../src/store/repo.js";
import { flagsmith, type Feature, type Segment } from "../src/flagsmith/client.js";
import { advance, evaluate, reconcileStarting, rollback, startRollout, stagePct } from "../src/runner/rollout.js";
import { decide, requestApproval } from "../src/approvals/core.js";
import { registerAllExecutors } from "../src/approvals/registry.js";
import { missingExecutors } from "../src/approvals/core.js";

registerAllExecutors();

// ---- fake Flagsmith: records every write, can be told to fail ----
const calls: string[] = [];
let split = 0;
let defaultOn = false;
let failSplitTimes = 0; // next N setSplit calls throw
let failOverride = false;
let foreign: string[] = [];
const fake = flagsmith as unknown as Record<string, unknown>;
fake.env = async (name?: string) => ({ id: 1, name: name === "prod" || !name ? "production" : name, api_key: "k" });
fake.requireFeature = async (name: string): Promise<Feature> => ({ id: 42, name, environment_feature_state: { enabled: defaultOn } });
fake.findOrCreateRolloutSegment = async (): Promise<Segment> => ({ id: 9, name: "halyard_rollout_new_checkout__production", rules: [] });
fake.setSplit = async (_id: number, pct: number) => {
  if (failSplitTimes > 0) {
    failSplitTimes--;
    calls.push(`split-fail:${pct}`);
    throw new Error("Flagsmith 503");
  }
  calls.push(`split:${pct}`);
  split = pct;
};
fake.getSplit = async () => split;
fake.feature = async (name: string): Promise<Feature> => ({ id: 42, name, environment_feature_state: { enabled: defaultOn } });
fake.foreignOverrides = async () => ({ others: foreign, identityOverridesUnknown: false });
fake.ensureSegmentOverride = async () => {
  if (failOverride) throw new Error("override rejected");
  calls.push("override");
};
fake.auditLog = async () => [];
fake.dashboardLink = async () => "https://app.flagsmith.com/x";

const plan = { flag: "new_checkout", environment: "production", stages: [5, 25, 100], min_time_per_stage: "1s", rollback_if: { error_rate_above: 2 } };

function traffic(n: number, errorRate: number) {
  const errors = Math.round(n * errorRate);
  events.insert(Array.from({ length: n }, (_, i) => ({ user_id: `u${i % 50}`, flag: "new_checkout", enabled: true, ok: i >= errors })));
}

beforeEach(() => {
  useMemoryDb();
  foreign = [];
  calls.length = 0;
  split = 0;
  defaultOn = false;
  failSplitTimes = 0;
  failOverride = false;
});

test("every approval kind has an executor", () => {
  assert.deepEqual(missingExecutors(), []);
});

test("start: override is attached at 0% before the split is raised", async () => {
  const r = await startRollout(plan, "U1");
  assert.deepEqual(calls, ["split:0", "override", "split:5"]);
  assert.equal(r.state, "running");
  assert.equal(stagePct(r), 5);
});

test("start: refuses when the flag is already on for everyone, and records nothing live", async () => {
  defaultOn = true;
  await assert.rejects(() => startRollout(plan, "U1"), /already ON/);
  assert.deepEqual(calls, []);
  assert.equal(rollouts.latestFor("new_checkout"), undefined, "refused before anything was recorded or changed");
});

test("start: refuses when other overrides target the flag (a rollback couldn't undo them)", async () => {
  foreign = ['segment "beta_users"'];
  await assert.rejects(() => startRollout(plan, "U1"), /already has overrides .*beta_users/);
  assert.deepEqual(calls, []);
  assert.equal(rollouts.latestFor("new_checkout"), undefined);
});

test("start: a failure after the segment exists is undone (split back to 0%, row failed)", async () => {
  failOverride = true;
  await assert.rejects(() => startRollout(plan, "U1"), /override rejected/);
  assert.deepEqual(calls, ["split:0", "split:0"]);
  assert.equal(rollouts.latestFor("new_checkout")!.state, "failed");
  // and a new start is allowed afterwards
  failOverride = false;
  const r = await startRollout(plan, "U1");
  assert.equal(r.state, "running");
});

test("start: only one live rollout per flag+environment, even with two concurrent approvals; 'prod' is 'production'", async () => {
  const results = await Promise.allSettled([startRollout(plan, "U1"), startRollout({ ...plan, environment: "prod" }, "U2")]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.match(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), /already has a live rollout/);
});

test("start: if the default goes ON while starting (e.g. a scheduled version), the start is undone", async () => {
  const realOverride = fake.ensureSegmentOverride;
  fake.ensureSegmentOverride = async () => {
    calls.push("override");
    defaultOn = true; // a version went live right as we attached the override
  };
  await assert.rejects(() => startRollout(plan, "U1"), /turned ON for everyone/);
  fake.ensureSegmentOverride = realOverride;
  assert.ok(!calls.includes("split:5"), "nobody was let in");
  assert.equal(split, 0);
  assert.equal(rollouts.latestFor("new_checkout")!.state, "failed");
});

test("reconcile: a 'starting' row left by a crash is put back to 0% and marked failed", async () => {
  const r = rollouts.createStarting({ plan: { ...plan, stages: [5, 25, 100], strategy: "gradual", auto_advance: false, min_time_per_stage: "1s", rollback_if: { error_rate_above: 2 }, stale_after_full_rollout: "14d" }, createdBy: "U1" });
  rollouts.update(r.id, { segment_id: 9 });
  split = 5;
  // too fresh: left alone (might be in flight in another tick)
  await reconcileStarting();
  assert.equal(rollouts.get(r.id)!.state, "starting");
  const { getDb } = await import("../src/store/db.js");
  getDb().prepare("UPDATE rollouts SET created_at = ? WHERE id = ?").run(Date.now() - 10 * 60e3, r.id);
  await reconcileStarting();
  assert.equal(rollouts.get(r.id)!.state, "failed");
  assert.equal(split, 0);
});

test("error spike → automatic rollback to 0% and pending approvals cancelled", async () => {
  const r = await startRollout(plan, "U1");
  await requestApproval({ kind: "advance_stage", payload: { rolloutId: r.id, flag: r.flag, fromStage: 0 }, summary: "x", requestedBy: "halyard" });
  traffic(40, 0.25);
  await evaluate(rollouts.get(r.id)!);
  assert.equal(rollouts.get(r.id)!.state, "rolled_back");
  assert.equal(split, 0);
  assert.equal(approvals.pending().length, 0);
  assert.ok(rollouts.events(r.id).some((e) => e.type === "rolled_back" && e.actor === "halyard"));
});

test("after a rollback, a default that is still ON for everyone is reported loudly", async () => {
  const posted: string[] = [];
  const { setSlackClient } = await import("../src/slack/post.js");
  setSlackClient({ chat: { postMessage: async (m: { text: string }) => (posted.push(m.text), { channel: "C1", ts: "1" }), update: async () => ({}) } } as never);
  const r = await startRollout(plan, "U1");
  defaultOn = true; // someone turned the default on mid-rollout
  await rollback(r.id, "U1", "test");
  await new Promise((res) => setTimeout(res, 20));
  assert.ok(posted.some((t) => /still ON by default/.test(t)), posted.join("\n"));
  setSlackClient(undefined as never);
});

test("rollback retries through transient Flagsmith failures", async () => {
  const r = await startRollout(plan, "U1");
  failSplitTimes = 2;
  await rollback(r.id, "U1", "test");
  assert.equal(split, 0);
  assert.equal(rollouts.get(r.id)!.state, "rolled_back");
  assert.deepEqual(calls.slice(-3), ["split-fail:0", "split-fail:0", "split:0"]);
});

test("rollback that keeps failing: rollout stays live (next tick retries), failure recorded and alerted once", async () => {
  const r = await startRollout(plan, "U1");
  failSplitTimes = 1000;
  await assert.rejects(() => rollback(r.id, "halyard", "test"), /503/);
  assert.equal(rollouts.get(r.id)!.state, "running", "must not pretend it rolled back");
  assert.ok(rollouts.events(r.id).some((e) => e.type === "rollback_failed"));
  await assert.rejects(() => rollback(r.id, "halyard", "test"));
  const alerts = activity.since(0).filter((a) => a.action === "rollback_failed");
  assert.equal(alerts.length, 2, "each failure is logged");
  failSplitTimes = 0;
  await rollback(r.id, "halyard", "test");
  assert.equal(rollouts.get(r.id)!.state, "rolled_back");
});

test("healthy stage asks a person; approval advances; a second click does nothing", async () => {
  const r = await startRollout(plan, "U1");
  rollouts.update(r.id, { stage_started_at: Date.now() - 5000 });
  traffic(40, 0);
  await evaluate(rollouts.get(r.id)!);
  assert.equal(rollouts.get(r.id)!.state, "waiting");
  assert.equal(split, 5);
  const [card] = approvals.pending();
  assert.equal(card.kind, "advance_stage");
  assert.ok((await decide(card.id, "approved", "U2")).ok);
  assert.equal(split, 25);
  assert.equal((await decide(card.id, "approved", "U3")).ok, false);
  assert.equal(split, 25);
});

test("not enough traffic: holds quietly", async () => {
  const r = await startRollout(plan, "U1");
  rollouts.update(r.id, { stage_started_at: Date.now() - 5000 });
  traffic(3, 0);
  await evaluate(rollouts.get(r.id)!);
  assert.equal(rollouts.get(r.id)!.state, "running");
  assert.equal(approvals.pending().length, 0);
});

test("auto_advance moves on by itself and completes", async () => {
  const r = await startRollout({ ...plan, auto_advance: true }, "U1");
  for (const expected of [25, 100]) {
    rollouts.update(r.id, { stage_started_at: Date.now() - 5000 });
    traffic(20, 0);
    await evaluate(rollouts.get(r.id)!);
    assert.equal(split, expected);
  }
  rollouts.update(r.id, { stage_started_at: Date.now() - 5000 });
  traffic(20, 0);
  await evaluate(rollouts.get(r.id)!);
  assert.equal(rollouts.get(r.id)!.state, "completed");
});

test("rejecting a stage approval holds the rollout", async () => {
  const r = await startRollout(plan, "U1");
  rollouts.update(r.id, { stage_started_at: Date.now() - 5000 });
  traffic(20, 0);
  await evaluate(rollouts.get(r.id)!);
  await decide(approvals.pending()[0].id, "rejected", "U2");
  assert.equal(rollouts.get(r.id)!.state, "paused");
  await assert.rejects(() => advance(r.id, "U2"), /paused/);
});

test("resolve: ambiguous when a flag rolls out in two environments", async () => {
  await startRollout(plan, "U1");
  await startRollout({ ...plan, environment: "staging" }, "U1");
  assert.throws(() => rollouts.resolve("new_checkout"), /production and staging: say which/);
  assert.equal(rollouts.resolve("new_checkout", "staging").environment, "staging");
  assert.throws(() => rollouts.resolve("other"), /no active/);
});
