import { test } from "node:test";
import assert from "node:assert/strict";
import OpenAI from "openai";
import { afterCards } from "../src/agent/loop.js";
import { isUnavailable } from "../src/agent/llm.js";
import { failureText } from "../src/slack/app.js";
import { setSlackClient, slackName, toMrkdwn } from "../src/slack/post.js";
import { decide, registerExecutor, requestApproval } from "../src/approvals/core.js";

const posts: { text: string; thread_ts?: string; blocks?: unknown }[] = [];
let n = 0;
setSlackClient({
  chat: {
    postMessage: async (a: { text: string; thread_ts?: string; blocks?: unknown }) => {
      posts.push(a);
      return { channel: "C1", ts: `${++n}.0` };
    },
    update: async () => ({ ok: true }),
  },
} as never);

test("Markdown from the model becomes Slack mrkdwn, code untouched", () => {
  assert.equal(toMrkdwn("**No changes** for `a**b**`"), "*No changes* for `a**b**`");
  assert.equal(toMrkdwn("see [the flag](https://x.io/f?a=1)"), "see <https://x.io/f?a=1|the flag>");
  assert.equal(toMrkdwn("## Summary\nbody"), "*Summary*\nbody");
  assert.equal(toMrkdwn("```\n**keep**\n```"), "```\n**keep**\n```");
  assert.equal(toMrkdwn("snake_case_name stays"), "snake_case_name stays");
});

test("a reply that only announces the card is dropped; real content is kept", () => {
  assert.equal(afterCards("Posted an approval card to archive `x`. Nothing has changed yet."), "");
  assert.equal(afterCards("I've asked for approval."), "");
  assert.equal(afterCards(""), "");
  const extra = "*Heads up:* no code references to `x` were found, so users may not see a change.";
  assert.equal(afterCards(extra), extra);
});

test("Flagsmith names keep underscores and can't inject formatting", () => {
  assert.equal(slackName("eval_beta_testers"), "`eval_beta_testers`");
  assert.equal(slackName("a`*b*`<!here>"), "`a*b*&lt;!here&gt;`");
});

test("an overloaded model gets a plain message, other errors keep their detail", () => {
  const overloaded = new OpenAI.APIError(503, { message: "server_is_overloaded" }, "503 overloaded", new Headers());
  assert.ok(isUnavailable(overloaded));
  assert.match(failureText(overloaded), /overloaded or unreachable/);
  assert.doesNotMatch(failureText(overloaded), /503|auth_unavailable/);
  const bad = new OpenAI.APIError(400, { message: "bad tool schema" }, "400 bad tool schema", new Headers());
  assert.ok(!isUnavailable(bad));
  assert.match(failureText(bad), /bad tool schema/);
});

test("an approved archive confirms in the thread, a failure says so too", async () => {
  registerExecutor("archive_flag", async (p) => {
    if (p.flag === "broken") throw new Error("Flagsmith said no");
    return `Archived ${String(p.flag)} in Flagsmith`;
  });
  const ok = await requestApproval({ kind: "archive_flag", payload: { flag: "lmao" }, summary: "Archive lmao", requestedBy: "<@U1>", threadTs: "77.0", channel: "C1" });
  posts.length = 0;
  assert.equal((await decide(ok.id, "approved", "U1")).ok, true);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].thread_ts, "77.0");
  assert.match(posts[0].text, /Done: Archived lmao/);

  const bad = await requestApproval({ kind: "archive_flag", payload: { flag: "broken" }, summary: "Archive broken", requestedBy: "<@U1>", threadTs: "78.0", channel: "C1" });
  posts.length = 0;
  assert.equal((await decide(bad.id, "approved", "U1")).ok, false);
  assert.equal(posts.length, 1);
  assert.match(posts[0].text, /failed: Flagsmith said no/);
});

test("a drafted plan gets the requester as owner and loses a success metric the app never sends", async () => {
  const { TOOLS } = await import("../src/agent/tools.js");
  const { approvals, events } = await import("../src/store/repo.js");
  events.insert([{ user_id: "u1", flag: "f", environment: "production", enabled: true, name: "checkout_completed" }]);
  const propose = TOOLS.find((t) => t.name === "propose_rollout_plan")!;
  const base = { flag: "new_checkout", environment: "production", stages: [5, 100], min_time_per_stage: "30m", rollback_if: { error_rate_above: 2 } };
  const ctx = { user: "U9", channel: "C1", threadTs: "1.0" };

  const res = (await propose.run({ plan: { ...base, owner: "requester", success_metric: "error-free request rate" }, rationale: "r" }, ctx)) as { posted_approval: number; note: string };
  const plan = approvals.get(res.posted_approval)!.payload.plan as Record<string, unknown>;
  assert.equal(plan.owner, "<@U9>");
  assert.equal(plan.success_metric, undefined);
  assert.match(res.note, /Dropped success_metric/);
  approvals.decide(res.posted_approval, "cancelled", "test");
});
