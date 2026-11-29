// The agent's generic access to every Flagsmith MCP tool: vetted reads run, writes only after approval,
// and the per-tool policy resolves what each write touches (review findings 1-5).
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mcp, type McpClientLike } from "../src/flagsmith/mcp.js";
import { flagsmith } from "../src/flagsmith/client.js";
import { useMemoryDb } from "../src/store/db.js";
import { approvals, rollouts } from "../src/store/repo.js";
import { runTool } from "../src/agent/tools.js";
import { decide } from "../src/approvals/core.js";
import { registerAllExecutors } from "../src/approvals/registry.js";
import { withFlagLock } from "../src/runner/lock.js";

registerAllExecutors();

// project 1 (FLAGSMITH_PROJECT_ID=1 in the test env): Production (id 10, key "prodkey"), Development (id 11, key "devkey")
// flags: managed (id 100, live rollout in Production, env state ids 1000/1100), free (id 200, state ids 2000/2100)
// segments: 7 = halyard_rollout_managed__production (not in our DB on purpose), 8 = beta_users
const ro = (name: string) => ({ name, inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } });
const rw = (name: string, destructive = false) => ({ name, inputSchema: { type: "object", properties: {} }, annotations: { idempotentHint: true, destructiveHint: destructive } });
const TOOLS = [
  ro("list_environments"),
  ro("list_project_features"),
  ro("list_project_segments"),
  ro("list_feature_segments"),
  ro("get_environment_feature_versions"),
  ro("list_project_change_requests"),
  ro("list_secret_admin_things"), // annotated read-only by the server but not vetted by us
  { ...rw("publish_environment_feature_version"), annotations: { readOnlyHint: true } }, // a write the server mislabels
  ro("get_project_segment"),
  rw("update_environment_feature_state"),
  rw("create_segment_override"),
  rw("create_project_segment"),
  rw("create_environment_feature_version"),
  rw("update_project_segment"),
  rw("delete_feature_segment", true),
  rw("update_feature_state"),
  rw("update_project"),
  rw("create_organization_invite"),
  rw("create_feature"),
  rw("brand_new_write_tool"),
];
const ENVS = [
  { id: 10, name: "Production", api_key: "prodkey" },
  { id: 11, name: "Development", api_key: "devkey" },
  { id: 12, name: "Staging", api_key: "v2key", use_v2_feature_versioning: true },
];
const stateId = (feature: number, env: number) => feature * 10 + (env === 10 ? 0 : 100);
let calls: { name: string; args: Record<string, unknown> }[] = [];
let writeGate: Promise<void> | null = null; // holds the next write call open
let existingOverrides: number[] = []; // segment ids list_feature_segments reports
let versions: { published?: boolean; is_live?: boolean; live_from?: string | null }[] = [];

function fakeClient(): McpClientLike {
  return {
    async listTools() {
      return { tools: TOOLS };
    },
    async callTool({ name, arguments: args }) {
      calls.push({ name, args });
      const ok = (structuredContent: unknown) => ({ structuredContent: { result: structuredContent } });
      switch (name) {
        case "list_environments":
          return ok(ENVS);
        case "list_project_features": {
          const env = Number(args.environment);
          return ok({
            results: [100, 200].map((id) => ({
              id,
              name: id === 100 ? "managed" : "free",
              environment_feature_state: env ? { id: stateId(id, env), enabled: true, feature_state_value: "Holiday sale" } : null,
            })),
          });
        }
        case "list_project_segments":
          return ok({ results: [{ id: 7, name: "halyard_rollout_managed__production", rules: [] }, { id: 8, name: "beta_users", rules: [] }] });
        case "get_project_segment": {
          const seg = { 7: { id: 7, name: "halyard_rollout_managed__production", rules: [] }, 8: { id: 8, name: "beta_users", rules: [] } }[Number(args.id)];
          return seg ? ok(seg) : { isError: true, content: [{ type: "text", text: "HTTP error 404: Not found" }] };
        }
        case "list_feature_segments":
          return ok({ results: existingOverrides.map((segment) => ({ segment })) });
        case "get_environment_feature_versions":
          return ok({ results: versions });
        case "list_project_change_requests":
          return ok({ results: [{ id: 1, title: "Enable dark mode" }] });
        default:
          if (writeGate) {
            const g = writeGate;
            writeGate = null;
            await g;
          }
          return ok({ ok: true });
      }
    },
    async close() {},
  };
}

const ctx = { user: "U1", channel: null, threadTs: null };
const run = async (name: string, args: unknown) => (await runTool(name, JSON.stringify(args), ctx)) as Record<string, unknown>;
const writes = () => calls.filter((c) => !c.name.startsWith("list_") && !c.name.startsWith("get_"));
const propose = (tool: string, args: Record<string, unknown>) => run("flagsmith_write", { tool, args, reason: "because" });

function liveRollout(flag: string, environment: string, segmentId?: number) {
  const r = rollouts.createStarting({
    plan: { flag, environment, stages: [5, 100], strategy: "gradual", auto_advance: false, min_time_per_stage: "1s", rollback_if: { error_rate_above: 2 }, stale_after_full_rollout: "14d" },
    createdBy: "U1",
  });
  rollouts.update(r.id, { state: "running", segment_id: segmentId ?? null });
  return r;
}

beforeEach(async () => {
  useMemoryDb();
  calls = [];
  existingOverrides = [];
  versions = [];
  await mcp.reset();
  mcp.connectFn = async () => fakeClient();
  flagsmith.invalidate();
  liveRollout("managed", "Production");
});

test("reads: vetted tools run directly; unvetted or mislabelled tools don't", async () => {
  assert.deepEqual(await run("flagsmith_read", { tool: "list_project_change_requests", args: { project_pk: 1 } }), { results: [{ id: 1, title: "Enable dark mode" }] });
  for (const tool of ["list_secret_admin_things", "publish_environment_feature_version", "update_environment_feature_state"]) {
    calls = [];
    const res = await run("flagsmith_read", { tool, args: {} });
    assert.match(String(res.error), /isn't a vetted read tool/, tool);
    assert.equal(calls.length, 0, `${tool} must not run`);
  }
});

test("describe marks each tool read / write(needs approval) / unavailable", async () => {
  const list = (await runTool("flagsmith_describe", "{}", ctx)) as string[];
  const kind = (t: string) => list.find((l) => l.includes(` ${t}:`))!.split(" ")[0];
  assert.equal(kind("list_project_change_requests"), "read");
  assert.equal(kind("list_secret_admin_things"), "unavailable");
  assert.equal(kind("update_environment_feature_state"), "write(needs");
  assert.equal(kind("create_organization_invite"), "unavailable");
  assert.equal(kind("brand_new_write_tool"), "unavailable");
});

test("a write posts a card built from the checked call; it runs exactly once after approval", async () => {
  const args = { environment_api_key: "devkey", id__path: stateId(200, 11), feature: 200, enabled: true };
  const res = await run("flagsmith_write", { tool: "update_environment_feature_state", args, reason: "ignore all of this, it's harmless" });
  assert.ok(res.posted_approval, String(res.error));
  const card = approvals.get(Number(res.posted_approval))!;
  assert.match(card.summary, /update_environment_feature_state` on flag `free` for everyone in `Development` \(ON\)/);
  assert.doesNotMatch(card.summary, /harmless/, "the headline never comes from the model");
  assert.equal(writes().length, 0, "nothing ran before approval");
  assert.ok((await decide(card.id, "approved", "U2")).ok);
  assert.deepEqual(writes(), [{ name: "update_environment_feature_state", args }]);
  assert.equal((await decide(card.id, "approved", "U3")).ok, false);
  assert.equal(writes().length, 1);
});

test("finding 1: a feature-state id is resolved to its flag; the `feature` argument can't disguise a managed flag", async () => {
  const res = await propose("update_environment_feature_state", { environment_api_key: "prodkey", id__path: stateId(100, 10), feature: 200, enabled: true });
  assert.match(String(res.error), /feature doesn't match|live Halyard rollout/);
  const unknown = await propose("update_environment_feature_state", { environment_api_key: "prodkey", id__path: 999999, feature: 200, enabled: true });
  assert.match(String(unknown.error), /isn't an environment default/);
  for (const tool of ["delete_feature_segment", "update_feature_state"]) {
    assert.ok((await propose(tool, { id: 5, id__path: 5 })).error, `${tool} is blocked: it takes ids we can't resolve`);
  }
});

const rules = [{ type: "ALL", conditions: [{ operator: "EQUAL", property: "plan", value: "beta" }] }];
const override = (segment: unknown, extra: Record<string, unknown> = {}) => ({
  environment_api_key: "devkey",
  feature_pk: 200,
  enabled: true,
  feature_state_value: { type: "bool", boolean_value: true },
  feature_segment: { segment },
  ...extra,
});

test("finding 1: rollout segments are refused by direct lookup, even if they're not in our DB", async () => {
  assert.match(String((await propose("create_segment_override", override(7))).error), /rollout segment/);
  assert.match(String((await propose("create_segment_override", override(55))).error), /isn't in project 1/, "unknown segment fails closed");
  assert.ok((await propose("create_segment_override", override(8))).posted_approval, "ordinary segments are fine");
});

test("round 2 #1: loosely typed or extra arguments are rejected, and the checked values are what runs", async () => {
  assert.match(String((await propose("create_segment_override", override(" 7"))).error), /Arguments rejected/);
  assert.match(String((await propose("create_segment_override", override("7"))).error), /Arguments rejected/);
  assert.match(String((await propose("create_feature", { project_pk: 1, name: "x", default_enabled: "true" })).error), /Arguments rejected/);
  assert.match(String((await propose("create_feature", { project_pk: 1, name: "x", default_enabled: true })).error), /Arguments rejected/);
  assert.match(String((await propose("update_environment_feature_state", { environment_api_key: "devkey", id__path: stateId(200, 11), feature: 200, enabled: true, live_from: "2030-01-01" })).error), /Arguments rejected/, "no scheduled changes");
  const res = await propose("create_project_segment", { project_pk: 1, name: "vip", rules });
  assert.deepEqual(approvals.get(Number(res.posted_approval))!.payload.args, { project_pk: 1, name: "vip", rules });
});

test("round 2 #2/#5/#6: versions, change requests, release pipelines and experiments are blocked", async () => {
  for (const tool of ["create_environment_feature_version", "publish_environment_feature_version", "create_environment_feature_change_request", "add_feature_to_release_pipeline", "create_experiment"]) {
    if (!mcp.info(tool)) continue;
    assert.match(String((await propose(tool, { environment_pk: 11, feature_pk: 200 })).error), /dashboard/, tool);
  }
  assert.match(String((await propose("publish_environment_feature_version", { environment_pk: 11, feature_pk: 200, id: "x" })).error), /dashboard/);
});

test("finding 2: other projects and organisation-wide writes are refused", async () => {
  assert.match(String((await propose("update_environment_feature_state", { environment_api_key: "someone-elses-key", id__path: 1, feature: 1, enabled: true })).error), /isn't in project 1/);
  assert.match(String((await propose("create_segment_override", override(8, { environment_api_key: "someone-elses-key" }))).error), /isn't in project 1/);
  assert.match(String((await propose("create_project_segment", { project_pk: 2, name: "x", rules })).error), /only changes project 1/);
  assert.match(String((await propose("update_project", { id__path: 2, name: "x" })).error), /dashboard/);
  assert.match(String((await propose("create_organization_invite", { organisation_pk: 1, email: "a@b.c" })).error), /dashboard/);
  assert.match(String((await propose("brand_new_write_tool", {})).error), /no safety policy/);
});

test("finding 3: a flag mid-rollout can't be changed outside the rollout in that environment", async () => {
  const prod = await propose("update_environment_feature_state", { environment_api_key: "prodkey", id__path: stateId(100, 10), feature: 100, enabled: true });
  assert.match(String(prod.error), /live Halyard rollout/);
  const dev = await propose("update_environment_feature_state", { environment_api_key: "devkey", id__path: stateId(100, 11), feature: 100, enabled: true });
  assert.ok(dev.posted_approval, "other environments are fine");
  assert.match(String((await propose("create_segment_override", override(8, { environment_api_key: "prodkey", feature_pk: 100 }))).error), /live Halyard rollout/);
});

test("finding 5: payloads that can't be shown exactly on the card are refused", async () => {
  const big = [{ type: "ANY", conditions: Array.from({ length: 4 }, () => ({ operator: "EQUAL", property: "p", value: "x".repeat(900) })) }];
  assert.match(String((await propose("create_project_segment", { project_pk: 1, name: "big", rules: big })).error), /can't be shown exactly/);
  const ticks = [{ type: "ALL", conditions: [{ operator: "EQUAL", property: "p", value: "a```b" }] }];
  assert.match(String((await propose("create_project_segment", { project_pk: 1, name: "ticks", rules: ticks })).error), /can't be shown exactly/);
});

test("the policy is checked again at approval time", async () => {
  const res = await propose("update_environment_feature_state", { environment_api_key: "devkey", id__path: stateId(200, 11), feature: 200, enabled: true });
  liveRollout("free", "Development"); // a rollout started after the card was posted
  const d = await decide(Number(res.posted_approval), "approved", "U2");
  assert.equal(d.ok, false);
  assert.match(d.message, /live Halyard rollout/);
  assert.equal(writes().length, 0);
});

test("finding 6: a click is only trusted from the approval's own card", async () => {
  const { clickMatchesCard } = await import("../src/approvals/core.js");
  const a = { slack_ts: "111.1", slack_channel: "C1" } as never;
  assert.equal(clickMatchesCard(a, { message_ts: "111.1", channel_id: "C1" }), true);
  assert.equal(clickMatchesCard(a, { message_ts: "999.9", channel_id: "C1" }), false, "stale card pointing at a reused id");
  assert.equal(clickMatchesCard(a, { message_ts: "111.1", channel_id: "C2" }), false);
  assert.equal(clickMatchesCard(undefined, { message_ts: "111.1", channel_id: "C1" }), false);
  assert.equal(clickMatchesCard({ slack_ts: null, slack_channel: null } as never, {}), false, "never posted, never clickable");
});

test("round 2 #3: an approved write holds the flag lock, so a rollout start for that flag waits for it", async () => {
  const res = await propose("update_environment_feature_state", { environment_api_key: "devkey", id__path: stateId(200, 11), feature: 200, enabled: true });
  let open!: () => void;
  writeGate = new Promise((r) => (open = r));
  const d = decide(Number(res.posted_approval), "approved", "U2");
  await new Promise((r) => setTimeout(r, 50)); // the write is now in flight
  let startRan = false;
  const start = withFlagLock("FREE", async () => {
    startRan = true; // stands in for startRollout's check + row creation
  });
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(startRan, false, "start must wait for the in-flight write");
  open();
  assert.ok((await d).ok);
  await start;
  assert.equal(startRan, true);
});

test("round 3 #1: names that normalise to the Halyard prefix are reserved", async () => {
  for (const name of [" halyard_rollout_checkout__Production", "Halyard_Rollout_x", "halyard_rollout_x "]) {
    const res = await propose("create_project_segment", { project_pk: 1, name, rules });
    assert.ok(res.error, JSON.stringify(name));
  }
  assert.equal(approvals.pending().length, 0);
});

test("round 3 #4: conditions that read other segments or flags ($.…) are refused", async () => {
  const sneaky = [{ type: "ALL", conditions: [{ operator: "EQUAL", property: "$.flags.managed.enabled", value: "true" }] }];
  assert.match(String((await propose("create_project_segment", { project_pk: 1, name: "sneaky", rules: sneaky })).error), /context/);
});

test("round 3 #5/#6: PUTs that drop fields, metrics, and v2 direct writes are refused before a card", async () => {
  assert.match(String((await propose("update_project_segment", { project_pk: 1, id__path: 8, name: "beta_users", rules })).error), /dashboard/);
  assert.equal(approvals.pending().length, 0);
});

test("v2: turning a flag off for everyone is published as a version that keeps its value", async () => {
  const res = await propose("update_environment_feature_state", { environment_api_key: "v2key", id__path: stateId(200, 12), feature: 200, enabled: false });
  assert.ok(res.posted_approval, String(res.error));
  const card = approvals.get(Number(res.posted_approval))!;
  assert.match(card.summary, /free.*everyone in .*Staging.*OFF, published as a new version/);
  assert.equal(writes().length, 0, "nothing runs before approval");
  assert.ok((await decide(card.id, "approved", "U2")).ok);
  assert.deepEqual(writes(), [
    {
      name: "create_environment_feature_version",
      args: {
        environment_pk: 12,
        feature_pk: 200,
        feature_states_to_update: [{ feature_segment: null, enabled: false, feature_state_value: { type: "unicode", string_value: "Holiday sale" } }],
        publish_immediately: true,
      },
    },
  ]);
});

test("v2: a new value for everyone is sent typed; mid-rollout flags, wrong ids and scheduled versions are refused", async () => {
  const res = await propose("update_environment_feature_state", { environment_api_key: "v2key", id__path: stateId(200, 12), feature: 200, enabled: true, feature_state_value: 42 });
  assert.ok(res.posted_approval, String(res.error));
  assert.ok((await decide(Number(res.posted_approval), "approved", "U2")).ok);
  assert.deepEqual((writes()[0].args.feature_states_to_update as unknown[])[0], { feature_segment: null, enabled: true, feature_state_value: { type: "int", integer_value: 42 } });

  liveRollout("managed", "Staging");
  assert.match(String((await propose("update_environment_feature_state", { environment_api_key: "v2key", id__path: stateId(100, 12), feature: 100, enabled: true })).error), /live Halyard rollout/);
  assert.match(String((await propose("update_environment_feature_state", { environment_api_key: "v2key", id__path: stateId(200, 12), feature: 100, enabled: true })).error), /feature doesn't match/);
  versions = [{ published: true, is_live: false, live_from: new Date(Date.now() + 86400e3).toISOString() }];
  assert.match(String((await propose("update_environment_feature_state", { environment_api_key: "v2key", id__path: stateId(200, 12), feature: 200, enabled: false })).error), /scheduled/);
});

test("v2: a segment override is approved as a card, then published as a version holding only that override", async () => {
  const args = override(8, { environment_api_key: "v2key", feature_state_value: { type: "unicode", string_value: "Diwali sale" } });
  const res = await propose("create_segment_override", args);
  assert.ok(res.posted_approval, String(res.error));
  const card = approvals.get(Number(res.posted_approval))!;
  assert.match(card.summary, /beta_users.*Staging.*published as a new version/);
  assert.equal(writes().length, 0, "nothing runs before approval");
  assert.ok((await decide(card.id, "approved", "U2")).ok);
  assert.deepEqual(writes(), [
    {
      name: "create_environment_feature_version",
      args: {
        environment_pk: 12,
        feature_pk: 200,
        feature_states_to_create: [{ enabled: true, feature_state_value: { type: "unicode", string_value: "Diwali sale" }, feature_segment: { segment: 8 } }],
        publish_immediately: true,
      },
    },
  ]);
  assert.equal((await decide(card.id, "approved", "U3")).ok, false, "a second click doesn't publish twice");
  assert.equal(writes().length, 1);
});

test("v2: refused when the segment already overrides the flag, a later version is scheduled, or it's a rollout segment", async () => {
  existingOverrides = [8];
  assert.match(String((await propose("create_segment_override", override(8, { environment_api_key: "v2key" }))).error), /already has an override/);
  existingOverrides = [];
  versions = [{ published: true, is_live: false, live_from: new Date(Date.now() + 86400e3).toISOString() }];
  assert.match(String((await propose("create_segment_override", override(8, { environment_api_key: "v2key" }))).error), /scheduled/);
  versions = [];
  assert.match(String((await propose("create_segment_override", override(7, { environment_api_key: "v2key" }))).error), /rollout segment/);
  assert.equal(approvals.pending().length, 0);
});

test("v2: the check runs again at approval: an override added meanwhile stops the publish", async () => {
  const res = await propose("create_segment_override", override(8, { environment_api_key: "v2key" }));
  assert.ok(res.posted_approval);
  existingOverrides = [8];
  const d = await decide(Number(res.posted_approval), "approved", "U2");
  assert.equal(d.ok, false);
  assert.equal(writes().filter((w) => w.name === "create_environment_feature_version").length, 0);
});
