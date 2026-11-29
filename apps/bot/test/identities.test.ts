// The app reports who each user is (name + traits); identity lookups use them so answers match the app.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { useMemoryDb } from "../src/store/db.js";
import { identities } from "../src/store/repo.js";
import { flagsmith } from "../src/flagsmith/client.js";
import { runTool } from "../src/agent/tools.js";
import { startHttp } from "../src/http/server.js";

useMemoryDb();

const calls: { identifier: string; traits?: Record<string, unknown> }[] = [];
const fake = flagsmith as unknown as Record<string, unknown>;
fake.env = async () => ({ id: 1, name: "production", api_key: "k" });
fake.dashboardLink = async () => "https://app.flagsmith.com";
fake.identityFlags = async (_env: string, identifier: string, traits?: Record<string, unknown>) => {
  calls.push({ identifier, traits });
  return [{ feature: { name: "holiday_banner" }, enabled: true, feature_state_value: "Diwali sale", reason: "TARGETING_MATCH;segment=india_shoppers" }];
};

const ctx = { user: "U1" };
const lookup = async (args: unknown) => (await runTool("get_identity_flags", JSON.stringify(args), ctx)) as Record<string, unknown>;

test("POST /identities stores names and traits; junk rows and bad trait values are dropped", async () => {
  const server = startHttp();
  await new Promise((r) => server.once("listening", r));
  after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/identities`;
  const body = JSON.stringify([
    { identifier: "user-2", name: "Priya", traits: { country: "IN", plan: "pro", nested: { x: 1 } } },
    { name: "no identifier" },
  ]);
  assert.equal((await fetch(url, { method: "POST", headers: { "Content-Type": "text/plain" }, body })).status, 415);
  const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body });
  assert.equal(res.status, 202);
  assert.deepEqual(await res.json(), { accepted: 1 });
  assert.deepEqual(identities.find("user-2"), { identifier: "user-2", name: "Priya", traits: { country: "IN", plan: "pro" } });
});

test("get_identity_flags resolves a name and evaluates with the reported traits", async () => {
  identities.upsert([{ identifier: "user-1", name: "Sam", traits: { country: "US", plan: "free" } }]);
  calls.length = 0;
  const out = await lookup({ identifier: "sam" });
  assert.deepEqual(calls, [{ identifier: "user-1", traits: { country: "US", plan: "free" } }]);
  assert.equal(out.identifier, "user-1");
  assert.equal(out.name, "Sam");
  assert.equal(out.traits_source, "reported by the app");
});

test("what-if traits override reported ones; unknown users get none", async () => {
  identities.upsert([{ identifier: "user-1", name: "Sam", traits: { country: "US", plan: "free" } }]);
  calls.length = 0;
  await lookup({ identifier: "user-1", traits: { country: "IN" } });
  assert.deepEqual(calls[0], { identifier: "user-1", traits: { country: "IN", plan: "free" } });
  const out = await lookup({ identifier: "stranger@x.com" });
  assert.deepEqual(calls[1], { identifier: "stranger@x.com", traits: {} });
  assert.match(String(out.traits_source), /none known/);
});

test("who_gets_flag evaluates every reported user with their traits and lists who gets it", async () => {
  useMemoryDb();
  identities.upsert([
    { identifier: "user-1", name: "Sam", traits: { country: "US" } },
    { identifier: "user-2", name: "Priya", traits: { country: "IN" } },
    { identifier: "user-4", name: "Maya", traits: { country: "IN" } },
  ]);
  fake.identityFlags = async (_env: string, _id: string, traits?: Record<string, unknown>) => [
    traits?.country === "IN"
      ? { feature: { name: "holiday_banner" }, enabled: true, feature_state_value: "Diwali sale", reason: "TARGETING_MATCH;segment=india_shoppers" }
      : { feature: { name: "holiday_banner" }, enabled: false, feature_state_value: null, reason: "DEFAULT" },
  ];
  const out = (await runTool("who_gets_flag", JSON.stringify({ flag: "holiday_banner" }), ctx)) as Record<string, unknown>;
  assert.equal(out.users_checked, 3);
  assert.equal(out.on, 2);
  assert.deepEqual(out.on_by_reason, { "TARGETING_MATCH;segment=india_shoppers": 2 });
  assert.deepEqual((out.users as { id: string }[]).map((u) => u.id), ["user-2", "user-4"]);
  const missing = (await runTool("who_gets_flag", JSON.stringify({ flag: "nope" }), ctx)) as Record<string, unknown>;
  assert.match(String(missing.error), /No flag named nope/);
});
