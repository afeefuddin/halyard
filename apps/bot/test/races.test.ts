// Regression tests for the review findings (races, lost actions, stale state).
import { test, beforeEach, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { getDb, useMemoryDb } from "../src/store/db.js";
import { approvals, events, rollouts } from "../src/store/repo.js";
import { flagsmith } from "../src/flagsmith/client.js";
import { advance, evaluate, rollback, startRollout, tick } from "../src/runner/rollout.js";
import { decide, requestApproval } from "../src/approvals/core.js";
import { registerAllExecutors } from "../src/approvals/registry.js";
import { setSlackClient } from "../src/slack/post.js";
import { startHttp } from "../src/http/server.js";

registerAllExecutors();

const splits = new Map<number, number>();
let gate: Promise<void> | null = null; // blocks setSplit on segment 1 while set
let gateOnce: Promise<void> | null = null; // blocks only the next setSplit on segment 1
let failAll = false;
let foreign: string[] = [];
const fake = flagsmith as unknown as Record<string, unknown>;
fake.env = async (n?: string) => ({ id: 1, name: !n || n === "prod" ? "production" : n, api_key: "k" });
fake.requireFeature = async (name: string) => ({ id: 42, name: name.toLowerCase(), environment_feature_state: { enabled: false } });
fake.findOrCreateRolloutSegment = async (flag: string) => ({ id: flag === "a" ? 1 : 2, name: "halyard_rollout_" + flag, rules: [] });
fake.setSplit = async (id: number, pct: number) => {
  if (gateOnce && id === 1) {
    const g = gateOnce;
    gateOnce = null;
    await g;
  }
  if (gate && id === 1) await gate;
  if (failAll) throw new Error("Flagsmith 503");
  splits.set(id, pct);
};
fake.feature = async (name: string) => ({ id: 42, name: name.toLowerCase(), environment_feature_state: { enabled: false } });
fake.foreignOverrides = async () => ({ others: foreign, identityOverridesUnknown: false });
fake.ensureSegmentOverride = async () => {};
fake.auditLog = async () => [];
fake.dashboardLink = async () => "x";

const plan = (flag: string, auto = false) => ({ flag, environment: "production", stages: [5, 25, 100], min_time_per_stage: "1s", auto_advance: auto, rollback_if: { error_rate_above: 2 } });
const traffic = (flag: string, n: number, bad: number, environment = "production") =>
  events.insert(Array.from({ length: n }, (_, i) => ({ user_id: "u" + i, flag, environment, enabled: true, ok: i >= bad })));
const age = (id: number) => getDb().prepare("UPDATE rollouts SET stage_started_at = ? WHERE id = ?").run(Date.now() - 60e3, id);
const tickMs = () => new Promise((r) => setTimeout(r, 10));

// Fake Slack so we can make it fail or hang
let slackFails = { post: false, update: false, hang: false };
let updateGate: Promise<void> | null = null;
const never = () => new Promise<never>(() => {});
setSlackClient({
  chat: {
    postMessage: async () => {
      if (slackFails.hang) return never();
      if (slackFails.post) throw new Error("slack rate limited");
      return { channel: "C1", ts: String(Date.now() + Math.random()) };
    },
    update: async () => {
      if (updateGate) {
        const g = updateGate;
        updateGate = null;
        await g;
      }
      if (slackFails.hang) return never();
      if (slackFails.update) throw new Error("message_not_found");
      return {};
    },
  },
} as never);

beforeEach(() => {
  useMemoryDb();
  foreign = [];
  splits.clear();
  gate = null;
  gateOnce = null;
  failAll = false;
  slackFails = { post: false, update: false, hang: false };
  updateGate = null;
});

test("H1: a stale tick can't revive a rollout a person rolled back meanwhile", async () => {
  await startRollout(plan("a"), "U1");
  const b = await startRollout(plan("b"), "U1");
  traffic("a", 40, 20);
  traffic("b", 40, 0);
  age(b.id);
  let open!: () => void;
  gate = new Promise((r) => (open = r));
  const t = tick(); // blocks inside a's rollback
  await tickMs();
  await rollback(b.id, "U2", "person says stop");
  open();
  await t;
  assert.equal(rollouts.get(b.id)!.state, "rolled_back");
  assert.equal(splits.get(2), 0);
  assert.equal(approvals.pending().filter((x) => x.payload.rolloutId === b.id).length, 0, "no advance card for a rolled-back rollout");
});

test("H2: a failed manual rollback is retried by the next tick and blocks advancing", async () => {
  const a = await startRollout(plan("a", true), "U1");
  failAll = true;
  await assert.rejects(() => rollback(a.id, "U2", "stop"));
  assert.ok(rollouts.get(a.id)!.rollback_pending);
  await assert.rejects(() => advance(a.id, "U3"), /rollback in progress/);
  failAll = false;
  traffic("a", 40, 0);
  age(a.id);
  await tick();
  assert.equal(rollouts.get(a.id)!.state, "rolled_back");
  assert.equal(splits.get(1), 0, "must roll back, not auto-advance");
  assert.equal(rollouts.get(a.id)!.rollback_pending, null);
});

test("H3: a rollback requested while an advance is in flight wins", async () => {
  const a = await startRollout(plan("a"), "U1");
  let open!: () => void;
  gateOnce = new Promise((r) => (open = r)); // only the advance's Flagsmith call is slow
  const adv = advance(a.id, "U3");
  await tickMs();
  const rb = rollback(a.id, "U2", "stop");
  await tickMs();
  open();
  await adv;
  await rb;
  assert.equal(rollouts.get(a.id)!.state, "rolled_back");
  assert.equal(splits.get(1), 0);
});

test("H4: flag name case can't create a second live rollout", async () => {
  await startRollout(plan("new_checkout"), "U1");
  await assert.rejects(() => startRollout(plan("New_Checkout"), "U1"), /already has a live rollout/);
  assert.equal(rollouts.latestFor("new_checkout")!.flag, "new_checkout");
});

test("M1: a Slack error while updating the card doesn't lose the approved action", async () => {
  const a = await startRollout(plan("a"), "U1");
  age(a.id);
  traffic("a", 40, 0);
  await evaluate(a.id);
  const [card] = approvals.pending();
  slackFails.update = true;
  const res = await decide(card.id, "approved", "U2");
  assert.ok(res.ok, res.message);
  assert.equal(splits.get(1), 25);
});

test("M2: if the stage card can't be posted, the next tick posts it again", async () => {
  const a = await startRollout(plan("a"), "U1");
  age(a.id);
  traffic("a", 40, 0);
  slackFails.post = true;
  await evaluate(a.id); // card posting is in the background now; evaluate itself never waits on Slack
  await tickMs();
  assert.equal(approvals.pending().length, 0, "no orphaned pending card");
  slackFails.post = false;
  await evaluate(a.id);
  await tickMs();
  assert.equal(rollouts.get(a.id)!.state, "waiting");
  assert.equal(approvals.pending().length, 1);
});

test("M3: errors in another environment don't roll back this one", async () => {
  const a = await startRollout(plan("a"), "U1");
  traffic("a", 40, 30, "staging");
  await evaluate(a.id);
  assert.equal(rollouts.get(a.id)!.state, "running");
  traffic("a", 40, 30, "production");
  await evaluate(a.id);
  assert.equal(rollouts.get(a.id)!.state, "rolled_back");
});

test("M4: Adopt/Revert cards do nothing once the rollout finished", async () => {
  const a = await startRollout(plan("a", true), "U1");
  const adopt = await requestApproval({ kind: "adopt_change", payload: { rolloutId: a.id, flag: "a", actual: 50, expected: 5 }, summary: "x", requestedBy: "halyard" });
  await rollback(a.id, "U2", "stop");
  // rollback cancels the card; force-check the executor path too
  assert.equal(approvals.get(adopt.id)!.status, "cancelled");
  const again = await requestApproval({ kind: "adopt_change", payload: { rolloutId: a.id, flag: "a", actual: 50, expected: 5 }, summary: "x", requestedBy: "halyard" });
  await decide(again.id, "rejected", "U3"); // "Revert"
  assert.equal(splits.get(1), 0, "revert must not raise a rolled-back flag");
  assert.equal(rollouts.get(a.id)!.state, "rolled_back");
});

test("M5: /events rejects browser requests and non-JSON bodies", async () => {
  const server = startHttp();
  await new Promise((r) => server.once("listening", r));
  after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/events`;
  const body = JSON.stringify([{ user_id: "u", flag: "a", enabled: true, ok: false }]);
  const fromPage = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain", Origin: "https://evil.example" }, body });
  assert.equal(fromPage.status, 403);
  const textPlain = await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body });
  assert.equal(textPlain.status, 415);
  const ok = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  assert.equal(ok.status, 202);
});

// ---- second review ----

test("R1: a hung Slack never delays a rollback (advance → rollback while every Slack call hangs)", async () => {
  const a = await startRollout(plan("a"), "U1");
  slackFails.hang = true;
  const t0 = Date.now();
  await advance(a.id, "U3");
  await rollback(a.id, "U2", "stop");
  assert.ok(Date.now() - t0 < 1000, `took ${Date.now() - t0}ms`);
  assert.equal(splits.get(1), 0);
  assert.equal(rollouts.get(a.id)!.state, "rolled_back");
});

test("R1: one rollout stuck on Slack doesn't hold up another rollout's auto-rollback", async () => {
  const a = await startRollout(plan("a"), "U1");
  const b = await startRollout(plan("b"), "U1");
  age(a.id);
  traffic("a", 40, 0); // a will want a card
  traffic("b", 40, 30); // b is on fire
  slackFails.hang = true;
  const t = tick();
  await new Promise((r) => setTimeout(r, 200)); // well under the Slack timeout
  assert.equal(rollouts.get(b.id)!.state, "rolled_back", "b must roll back while a is still stuck on Slack");
  assert.equal(splits.get(2), 0);
  await t;
});

test("R2: no duplicate stage card while an approval is executing, and old cards are cancelled on advance", async () => {
  const a = await startRollout(plan("a"), "U1");
  age(a.id);
  traffic("a", 40, 0);
  await evaluate(a.id);
  await tickMs();
  const [card] = approvals.pending();
  let open!: () => void;
  updateGate = new Promise((r) => (open = r)); // decide's "Approved, running…" card edit is slow
  const d = decide(card.id, "approved", "U2");
  await tickMs();
  await evaluate(a.id); // lock is free here; previously this posted a second card
  await tickMs();
  assert.equal(approvals.open("advance_stage").length, 1, "only the approved card");
  open();
  assert.ok((await d).ok);
  assert.equal(splits.get(1), 25);
  assert.equal(approvals.pending().length, 0);
});

test("R3: a Revert that fails in Flagsmith is reported, not swallowed", async () => {
  const a = await startRollout(plan("a"), "U1");
  const card = await requestApproval({ kind: "adopt_change", payload: { rolloutId: a.id, flag: "a", actual: 50, expected: 5 }, summary: "x", requestedBy: "halyard" });
  failAll = true;
  const res = await decide(card.id, "rejected", "U2");
  assert.equal(res.ok, false);
  assert.match(res.message, /503/);
  assert.equal(approvals.get(card.id)!.status, "failed");
});

test("case-insensitive lookup: 'roll back New_Checkout' finds new_checkout", async () => {
  await startRollout(plan("new_checkout"), "U1");
  assert.equal(rollouts.resolve("New_Checkout").flag, "new_checkout");
});
