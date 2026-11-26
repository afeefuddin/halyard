import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Fake OpenAI-compatible proxy: first asks for a tool, then answers using the tool result.
const seen: { messages: { role: string; content?: string }[]; tools?: { function: { name: string } }[] }[] = [];
let server: http.Server;

before(async () => {
  server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    seen.push(body);
    const last = body.messages[body.messages.length - 1];
    const message =
      last.role === "tool"
        ? { role: "assistant", content: `*new_checkout is ON* because ${JSON.parse(last.content).flags[0].reason}` }
        : {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "call_1", type: "function", function: { name: "get_identity_flags", arguments: JSON.stringify({ identifier: "123", flag: "new_checkout" }) } }],
          };
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 0, model: "fake", choices: [{ index: 0, finish_reason: "stop", message }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  process.env.LLM_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  process.env.LLM_MODEL = "fake";
});
after(() => server.close());

test("agent loop: calls a read tool, feeds the result back, returns the answer; gated tools are offered but read-only mode hides them", async () => {
  const { flagsmith } = await import("../src/flagsmith/client.js");
  const fake = flagsmith as unknown as Record<string, unknown>;
  fake.identityFlags = async () => [{ feature: { id: 1, name: "new_checkout", type: "STANDARD" }, enabled: true, feature_state_value: null, reason: "TARGETING_MATCH; segment=halyard_rollout_new_checkout__production" }];
  fake.dashboardLink = async () => "https://app.flagsmith.com/x";

  const { runAgent } = await import("../src/agent/loop.js");
  const res = await runAgent({ prompt: "which checkout does user 123 get?", ctx: { user: "U1" } });
  assert.match(res.text, /new_checkout is ON/);
  assert.match(res.text, /halyard_rollout_new_checkout/);
  assert.deepEqual(res.toolsUsed, ["get_identity_flags"]);

  const offered = seen[0].tools!.map((t) => t.function.name);
  assert.ok(offered.includes("propose_rollout_plan") && offered.includes("rollback_flag"));

  seen.length = 0;
  await runAgent({ prompt: "x", ctx: { user: "U1" }, readOnly: true });
  const ro = seen[0].tools!.map((t) => t.function.name);
  assert.ok(!ro.includes("rollback_flag") && !ro.includes("propose_action"));
});
