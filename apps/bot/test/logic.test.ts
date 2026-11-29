
import { test } from "node:test";
import assert from "node:assert/strict";
import { parsePlan } from "../src/runner/plans.js";
import { scoreDiff, suggestFlagName } from "../src/github/score.js";
import { findStale } from "../src/checks/stale.js";
import { codeDrift, rolloutDrift } from "../src/checks/drift.js";
import { offRules, percentageRules, readSplit, rolloutSegmentName } from "../src/flagsmith/client.js";
import { FlagsmithMcp } from "../src/flagsmith/mcp.js";
import type { Feature } from "../src/flagsmith/client.js";
import type { Rollout } from "../src/types.js";

test("plan: defaults, percent strings, ascending stages, adds 100", () => {
  const p = parsePlan(`flag: new_checkout\nenvironment: production\nstages: [5, 25, 50]\nrollback_if: { error_rate_above: "2%" }\n`);
  assert.deepEqual(p.stages, [5, 25, 50, 100]);
  assert.equal(p.rollback_if.error_rate_above, 2);
  assert.equal(p.min_time_per_stage, "30m");
  assert.equal(p.auto_advance, false);
  assert.throws(() => parsePlan({ flag: "x", environment: "p", stages: [50, 5] }), /go up/);
  assert.throws(() => parsePlan({ flag: "x", environment: "p", stages: [5], min_time_per_stage: "soon" }));
});

test("score: payments change without a flag is risky; tests/docs are not; flagged code is lower", () => {
  const risky = scoreDiff([{ filename: "src/payments/charge.ts", additions: 40, deletions: 2, patch: "+const res = await fetch(stripeUrl)\n+charge(amount)" }]);
  assert.ok(risky.score >= 60, `a new payment API call must cross the comment threshold (60), got ${risky.score}`);
  assert.ok(risky.categories.includes("payments"));
  const docs = scoreDiff([{ filename: "README.md", additions: 10, deletions: 0, patch: "+payment docs" }]);
  assert.equal(docs.score, 0);
  const flagged = scoreDiff([{ filename: "src/payments/charge.ts", additions: 40, deletions: 2, patch: "+if (flags.isFeatureEnabled('x')) charge()" }]);
  assert.ok(flagged.score < risky.score);
  const tuned = scoreDiff([{ filename: "src/payments/charge.ts", additions: 40, deletions: 2, patch: "+charge(amount)" }], { payments: -30 });
  assert.ok(tuned.score < 10);
  assert.equal(suggestFlagName(["src/checkout/payment.ts"]), "checkout_payment_v2");
});

const feature = (over: Partial<Feature>): Feature => ({ id: 1, name: "f", created_date: "2020-01-01T00:00:00Z", ...over });
const rollout = (over: Partial<Rollout>): Rollout => ({
  id: 1,
  flag: "new_checkout",
  environment: "production",
  plan: parsePlan({ flag: "new_checkout", environment: "production", stages: [5, 25, 50, 100], stale_after_full_rollout: "14d" }),
  state: "running",
  stage_index: 1,
  stage_started_at: Date.now(),
  segment_id: 9,
  feature_id: 1,
  rollback_pending: null,
  owner: null,
  created_by: "u",
  slack_channel: null,
  slack_ts: null,
  created_at: Date.now(),
  updated_at: Date.now(),
  ...over,
});

test("stale: fully-on old flag, completed rollout past its window, skip overrides and fresh flags", () => {
  const now = Date.parse("2026-11-24T00:00:00Z");
  const old = "2026-01-01T00:00:00Z";
  const res = findStale({
    features: [
      feature({ id: 1, name: "search_v2", environment_feature_state: { enabled: true, updated_at: old } }),
      feature({ id: 2, name: "fresh", environment_feature_state: { enabled: true, updated_at: "2026-11-20T00:00:00Z" } }),
      feature({ id: 3, name: "targeted", num_segment_overrides: 1, environment_feature_state: { enabled: false, updated_at: old } }),
      feature({ id: 4, name: "new_checkout", environment_feature_state: { enabled: false, updated_at: old } }),
    ],
    completedRollouts: [rollout({ state: "completed", updated_at: now - 20 * 86400e3 })],
    staleDays: 30,
    now,
  });
  assert.deepEqual(res.map((r) => [r.flag, r.keep]), [["search_v2", "on"], ["new_checkout", "on"]]);
});

test("drift: archived, deleted, never created, manual split change, default turned on", () => {
  const refs = [
    { flag: "old_banner", file: "a.ts", line: 1, text: "" },
    { flag: "gone", file: "a.ts", line: 2, text: "" },
    { flag: "typo_flag", file: "b.ts", line: 3, text: "" },
    { flag: "ok_flag", file: "b.ts", line: 4, text: "" },
  ];
  const d = codeDrift(refs, [feature({ id: 5, name: "old_banner", is_archived: true }), feature({ id: 6, name: "ok_flag" })], new Set(["gone"]));
  assert.deepEqual(d.map((x) => [x.type, x.flag]), [["archived_in_code", "old_banner"], ["deleted_in_code", "gone"], ["missing_in_flagsmith", "typo_flag"]]);
  const r = rollout({});
  assert.deepEqual(rolloutDrift(r, 25, false, 25), []);
  assert.deepEqual(rolloutDrift(r, 100, true, 25).map((x) => x.type), ["manual_split_change", "default_turned_on"]);
});

test("segment rules round-trip the split value", () => {
  assert.equal(readSplit({ id: 1, name: "s", rules: percentageRules(37) }), 37);
  // Anything but a tree Halyard writes is refused, including a trait-only replacement and a legacy 0% split
  assert.throws(() => readSplit({ id: 1, name: "s", rules: [{ type: "ALL", conditions: [{ operator: "EQUAL", property: "x", value: "1" }] }] }), /didn't write/);
  assert.throws(() => readSplit({ id: 1, name: "s", rules: percentageRules(0) }), /didn't write/, "0% split still matches hash 0");
  // Server serialisation quirks don't break verification: null -> "None", "25" -> "25.0", extra ids
  const off = JSON.parse(JSON.stringify(offRules()).replaceAll('"value":"1"', '"value":"None"').replaceAll('"type":"ALL"', '"id":3,"type":"ALL"'));
  assert.equal(readSplit({ id: 1, name: "s", rules: off }), 0);
  const quirky = JSON.parse(JSON.stringify(percentageRules(25)).replace('"value":"25"', '"value":"25.0"').replace('"property":null', '"property":"None"'));
  assert.equal(readSplit({ id: 1, name: "s", rules: quirky }), 25);
});

test("mcp args: flat, suffixed on collision, nested body", () => {
  const m = new FlagsmithMcp();
  const tools = (m as unknown as { tools: Map<string, { name: string; properties: Record<string, unknown> }> }).tools;
  tools.set("flat", { name: "flat", properties: { project_pk: {}, id: {}, name: {}, rules: {} } });
  tools.set("collide", { name: "collide", properties: { id__path: {}, id: {}, enabled: {} } });
  tools.set("nested", { name: "nested", properties: { project_pk: {}, body: {} } });
  assert.deepEqual(m.buildArgs("flat", { path: { project_pk: 1, id: 2 }, body: { name: "n", rules: [] } }), { project_pk: 1, id: 2, name: "n", rules: [] });
  assert.deepEqual(m.buildArgs("collide", { path: { id: 7 }, body: { enabled: true } }), { id__path: 7, enabled: true });
  assert.deepEqual(m.buildArgs("nested", { path: { project_pk: 1 }, body: { name: "n" } }), { project_pk: 1, body: { name: "n" } });
});

test("rollout segment names are keyed by feature and environment ids, so name tricks can't collide", () => {
  assert.notEqual(rolloutSegmentName("checkout", "prod__blue", 1, 10), rolloutSegmentName("checkout__prod", "blue", 2, 11));
  assert.ok(rolloutSegmentName("x".repeat(300), "prod", 7, 9).startsWith("halyard_rollout_7_9__"), "ids survive truncation");
});
