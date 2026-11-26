import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mcp, FlagsmithError, type McpClientLike } from "../src/flagsmith/mcp.js";
import { flagsmith, offRules, percentageRules, readSplit, type Segment } from "../src/flagsmith/client.js";
import { authorized } from "../src/http/server.js";

/**
 * A fake Flagsmith MCP server behind the real client code: exercises arg mapping,
 * retries, reconnects and split verification without network access.
 */
interface FakeServer {
  connects: number;
  calls: string[];
  segment: Segment;
  failNext: { status?: number; transport?: boolean }[];
  appendOnUpdate: boolean; // simulate a server that adds rules instead of replacing
}
let srv: FakeServer;

const TOOLS = [
  { name: "get_project_segment", inputSchema: { properties: { id: {}, project_pk: {} } }, annotations: { idempotentHint: true } },
  { name: "update_project_segment", inputSchema: { properties: { id__path: {}, project_pk: {}, id: {}, name: {}, rules: {} } }, annotations: { idempotentHint: true } },
  { name: "create_project_segment", inputSchema: { properties: { project_pk: {}, name: {}, rules: {} } }, annotations: { idempotentHint: false } },
];

function fakeClient(): McpClientLike {
  srv.connects++;
  const client: McpClientLike = {
    async listTools() {
      return { tools: TOOLS };
    },
    async callTool({ name, arguments: args }) {
      srv.calls.push(name);
      const f = srv.failNext.shift();
      if (f?.transport) {
        client.onclose?.();
        throw new Error("socket hang up");
      }
      if (f?.status) return { isError: true, content: [{ type: "text", text: `Error calling tool '${name}': HTTP error ${f.status}: boom` }] };
      if (name === "get_project_segment") return { structuredContent: structuredClone(srv.segment) };
      if (name === "update_project_segment") {
        assert.equal(args.id__path, srv.segment.id, "path id must use the suffixed key");
        const rules = args.rules as Segment["rules"];
        srv.segment.rules = srv.appendOnUpdate ? [...srv.segment.rules, ...percentageRules(Number(JSON.stringify(rules).match(/"value":"(\d+)"/)![1]))] : rules;
        return { structuredContent: srv.segment };
      }
      if (name === "create_project_segment") return { structuredContent: { id: 99, name: args.name, rules: args.rules } };
      throw new Error("unknown tool");
    },
    async close() {},
  };
  return client;
}

beforeEach(async () => {
  srv = { connects: 0, calls: [], segment: { id: 9, name: "halyard_rollout_x__production", rules: percentageRules(5) }, failNext: [], appendOnUpdate: false };
  await mcp.reset();
  mcp.connectFn = async () => fakeClient();
});

test("setSplit writes the whole rule tree and verifies by reading back", async () => {
  await flagsmith.setSplit(9, 25);
  assert.deepEqual(srv.calls, ["get_project_segment", "update_project_segment", "get_project_segment"]);
  assert.equal(await flagsmith.getSplit(9), 25);
});

test("setSplit fails loudly if Flagsmith appended rules instead of replacing them", async () => {
  srv.appendOnUpdate = true;
  await assert.rejects(() => flagsmith.setSplit(9, 25), /did not apply: expected exactly the 25% rule/);
  // getSplit refuses to guess with two split rules
  await assert.rejects(() => flagsmith.getSplit(9), /2 percentage-split rules/);
});

test("refuses to touch segments Halyard doesn't own", async () => {
  srv.segment.name = "beta_users";
  await assert.rejects(() => flagsmith.setSplit(9, 0), /not managed by Halyard/);
  assert.ok(!srv.calls.includes("update_project_segment"));
});

test("idempotent tools retry on 5xx/429 but not on 4xx", async () => {
  srv.failNext = [{ status: 503 }, { status: 429 }];
  assert.equal(await flagsmith.getSplit(9), 5);
  assert.equal(srv.calls.length, 3);

  srv.calls = [];
  srv.failNext = [{ status: 403 }];
  await assert.rejects(
    () => flagsmith.getSplit(9),
    (e: unknown) => e instanceof FlagsmithError && e.status === 403 && !e.transient,
  );
  assert.equal(srv.calls.length, 1);
});

test("a dropped session reconnects on the next attempt", async () => {
  await flagsmith.getSplit(9);
  assert.equal(srv.connects, 1);
  srv.failNext = [{ transport: true }];
  assert.equal(await flagsmith.getSplit(9), 5);
  assert.equal(srv.connects, 2);
});

test("create (POST) tools are never retried", async () => {
  await mcp.connect();
  srv.failNext = [{ status: 503 }];
  await assert.rejects(() => mcp.call("create_project_segment", { path: { project_pk: 1 }, body: { name: "n", rules: [] } }), /503/);
  assert.deepEqual(srv.calls, ["create_project_segment"]);
});

test("/events auth: open without a token, exact bearer match with one", () => {
  assert.equal(authorized(undefined, ""), true);
  assert.equal(authorized("Bearer s3cret", "s3cret"), true);
  assert.equal(authorized("Bearer s3cre", "s3cret"), false);
  assert.equal(authorized(undefined, "s3cret"), false);
});

test("0% is a rule that matches nobody (a 0% split still matches hash 0), and reads back as 0", async () => {
  await flagsmith.setSplit(9, 0);
  assert.deepEqual(srv.segment.rules, offRules());
  assert.ok(!JSON.stringify(srv.segment.rules).includes("PERCENTAGE_SPLIT"), "no split rule left at 0%");
  assert.equal(await flagsmith.getSplit(9), 0);
});

test("extra rules on a rollout segment are wiped by the next write, and refused when read", async () => {
  // someone created/edited the segment with a split OR "plan = beta"
  srv.segment.rules = [{ type: "ANY", conditions: [{ operator: "PERCENTAGE_SPLIT", property: null, value: "5" }, { operator: "EQUAL", property: "plan", value: "beta" }] }];
  await assert.rejects(() => flagsmith.getSplit(9), /rules Halyard didn't write/);
  await flagsmith.setSplit(9, 0);
  assert.deepEqual(srv.segment.rules, offRules(), "rollback leaves nothing that could still match");
  assert.equal(readSplit({ id: 1, name: "s", rules: percentageRules(37) }), 37);
});
