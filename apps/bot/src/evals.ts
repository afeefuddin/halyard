/**
 * End-to-end conversation evals: the real agent, LLM and Flagsmith, with Slack replaced by a recorder.
 * Prints what a person in Slack would see (messages, cards, card edits, reactions), and runs the checks.
 *
 *   pnpm evals              all scenarios
 *   pnpm evals archive      scenarios whose name contains "archive"
 *
 * Writes to Flagsmith only for flags named halyard_eval_*, which it archives at the end.
 */
process.env.DB_PATH = ":memory:";
process.env.SLACK_CHANNEL_ID ||= "CEVAL";
// Our own events port and store, so a live bot on the default ports is left alone.
process.env.HALYARD_PORT = "4191"; // not 4190: fetch refuses that port (ManageSieve is on the "bad ports" list)
const EVAL_STORE_PORT = 4290;

const { config } = await import("./config.js");
const { mcp } = await import("./flagsmith/mcp.js");
const { flagsmith } = await import("./flagsmith/client.js");
const { registerAllExecutors } = await import("./approvals/registry.js");
const { decide } = await import("./approvals/core.js");
const { setSlackClient } = await import("./slack/post.js");
const { answer } = await import("./slack/app.js");
const { rollouts, events } = await import("./store/repo.js");
const { getDb } = await import("./store/db.js");
const { startHttp } = await import("./http/server.js");
const { tick } = await import("./runner/rollout.js");
const { spawn } = await import("node:child_process");

type Msg = { ts: string; thread?: string; text: string; blocks?: unknown[]; edits: string[] };
const msgs: Msg[] = [];
const reactions: string[] = [];
let seq = 1000;
const fakeSlack = {
  chat: {
    postMessage: async (a: { channel: string; text: string; blocks?: unknown[]; thread_ts?: string }) => {
      const m: Msg = { ts: `${++seq}.0`, thread: a.thread_ts, text: a.text, blocks: a.blocks, edits: [] };
      msgs.push(m);
      return { ok: true, channel: a.channel, ts: m.ts };
    },
    update: async (a: { ts: string; text: string }) => {
      msgs.find((m) => m.ts === a.ts)?.edits.push(a.text);
      return { ok: true };
    },
  },
  reactions: {
    add: async (a: { name: string; timestamp: string }) => void reactions.push(`+${a.name}@${a.timestamp}`),
    remove: async (a: { name: string; timestamp: string }) => void reactions.push(`-${a.name}@${a.timestamp}`),
  },
};

const stamp = Date.now().toString(36);
const EVAL_FLAG = `halyard_eval_${stamp}`;
const USER = "UEVAL";

interface Turn {
  say: string;
  click?: "approve" | "reject";
  expect?: (t: TurnView) => string | null; // returns a problem, or null
}
interface TurnView {
  replies: Msg[]; // new messages in the thread this turn (cards included)
  cards: { id: number; msg: Msg }[];
  text: string; // all reply text joined
}
interface Scenario {
  name: string;
  turns: Turn[];
  /** Runs after the turns; returns problems. */
  after?: () => Promise<string[]>;
  /** Runs before the turns. */
  before?: () => Promise<void>;
}

const noCard = (t: TurnView) => (t.cards.length ? `posted ${t.cards.length} card(s), expected none` : null);
const oneCard = (t: TurnView) => (t.cards.length === 1 ? null : `expected 1 card, got ${t.cards.length}`);
const says = (re: RegExp) => (t: TurnView) => (re.test(t.text) ? null : `reply doesn't match ${re}`);
const all =
  (...fs: ((t: TurnView) => string | null)[]) =>
  (t: TurnView) =>
    fs.map((f) => f(t)).filter(Boolean).join("; ") || null;

const RO_FLAG = `halyard_eval_ro_${stamp}`;
const SEG_FLAG = `halyard_eval_sg_${stamp}`;
const SEG_NAME = `halyard_eval_in_${stamp}`;
const DF_FLAG = `halyard_eval_df_${stamp}`;

/** What a user with no traits gets for a flag in production. */
async function everyone(flag: string) {
  const f = (await flagsmith.identityFlags("production", "eval-anyone")).find((x) => x.feature.name === flag);
  return { on: !!f?.enabled, value: f?.feature_state_value };
}
async function waitForEveryone(flag: string, want: { on: boolean; value: unknown }, label: string): Promise<string | null> {
  let got = { on: false, value: undefined as unknown };
  for (let i = 0; i < 6; i++) {
    got = await everyone(flag);
    console.log(`  [edge] ${label}: ${got.on ? "ON" : "OFF"} ${JSON.stringify(got.value)}`);
    if (got.on === want.on && got.value === want.value) return null;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return `${label}: got ${got.on ? "ON" : "OFF"} ${JSON.stringify(got.value)}, wanted ${want.on ? "ON" : "OFF"} ${JSON.stringify(want.value)}`;
}
const SAMPLE = 300;

/** Ask Flagsmith's edge API how many of SAMPLE users get the flag ON: the number real users would see. */
async function onShare(flag: string): Promise<number> {
  let on = 0;
  for (let i = 0; i < SAMPLE; i += 20) {
    const batch = await Promise.all(
      Array.from({ length: Math.min(20, SAMPLE - i) }, (_, j) => flagsmith.identityFlags("production", `eval-user-${i + j}`)),
    );
    on += batch.filter((fs) => fs.find((f) => f.feature.name === flag)?.enabled).length;
  }
  return on / SAMPLE;
}

async function waitForShare(flag: string, ok: (share: number) => boolean, label: string): Promise<string | null> {
  let share = -1;
  for (let i = 0; i < 6; i++) {
    share = await onShare(flag);
    console.log(`  [edge] ${label}: ${(share * 100).toFixed(1)}% of ${SAMPLE} users get ${flag} ON`);
    if (ok(share)) return null;
    await new Promise((r) => setTimeout(r, 5000));
  }
  return `${label}: ${(share * 100).toFixed(1)}% of users ON`;
}

const CK_FLAG = `halyard_eval_ck_${stamp}`;
const STORE = `http://127.0.0.1:${EVAL_STORE_PORT}`;
let store: ReturnType<typeof spawn> | undefined;

async function startStore(flag: string) {
  store = spawn("pnpm", ["--filter", "@halyard/sample-store", "start"], {
    env: { ...process.env, STORE_HOST: "127.0.0.1", STORE_PORT: String(EVAL_STORE_PORT), STORE_CHECKOUT_FLAG: flag, STORE_FLAG_CACHE_MS: "2000" },
    stdio: "ignore",
    detached: true,
  });
  for (let i = 0; i < 40; i++) {
    if (await fetch(`${STORE}/health`).then((r) => r.ok, () => false)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error("eval store didn't start");
}

/** Checkout traffic from 400 users at ~rps until stopped. */
function traffic(rps: number) {
  let sent = 0;
  const t = setInterval(() => {
    for (let i = 0; i < rps; i++) {
      sent++;
      void fetch(`${STORE}/checkout?user=sim-${Math.floor(Math.random() * 400)}`).catch(() => {});
    }
  }, 1000);
  return { stop: () => clearInterval(t), sent: () => sent };
}

const SCENARIOS: Scenario[] = [
  { name: "list flags", turns: [{ say: "what flags do we have?", expect: all(noCard, says(/show_demo_button/)) }] },
  { name: "user why", turns: [{ say: "does user 123 get show_demo_button? why?", expect: all(noCard, says(/default|segment|override/i)) }] },
  { name: "missing flag", turns: [{ say: "is the flag totally_made_up_flag on in production?", expect: all(noCard, says(/(not|n['’]t|no)\b.*(exist|found)|no flag/i)) }] },
  {
    name: "create then archive",
    turns: [
      { say: `can you make a new flag ${EVAL_FLAG} and keep it off, it's a true/false flag`, expect: all(noCard, says(new RegExp(EVAL_FLAG))) },
      { say: "can you delete it now", click: "approve", expect: oneCard },
    ],
  },
  { name: "turn on in dev (v2)", turns: [{ say: "turn on show_demo_button in Development for everyone" }] },
  { name: "rollout ask", turns: [{ say: "roll out show_demo_button to 10% of production users" }] },
  { name: "segment create", turns: [{ say: "create a segment called eval_beta_testers for users whose plan trait is beta", click: "reject" }] },
  {
    // The demo's segment scene, in a versioned (v2) environment: create a segment, then give it its own value.
    name: "segment override v2",
    before: async () => {
      await flagsmith.createFeature(SEG_FLAG, "Halyard eval: segment override in a versioned environment");
      console.log(`  (created ${SEG_FLAG})`);
    },
    turns: [
      { say: `create a segment called ${SEG_NAME} where country equals IN`, click: "approve", expect: oneCard },
      { say: `show ${SEG_FLAG} as "Diwali sale: 30% off" to ${SEG_NAME} in production`, click: "approve", expect: oneCard },
    ],
    after: async () => {
      const problems: string[] = [];
      for (let i = 0; i < 6; i++) {
        const get = async (country: string) => (await flagsmith.identityFlags("production", `eval-${country}`, { country })).find((f) => f.feature.name === SEG_FLAG);
        const [india, us] = [await get("IN"), await get("US")];
        console.log(`  [edge] IN: ${india?.enabled ? "ON" : "OFF"} ${JSON.stringify(india?.feature_state_value)} (${india?.reason}) · US: ${us?.enabled ? "ON" : "OFF"} (${us?.reason})`);
        if (india?.enabled && india.feature_state_value === "Diwali sale: 30% off" && !us?.enabled) return problems;
        await new Promise((r) => setTimeout(r, 5000));
      }
      problems.push("India users don't get the segment's value (or US users do)");
      return problems;
    },
  },
  {
    // Turning a flag on/off for everyone in a versioned (v2) environment, from Slack.
    name: "default v2",
    before: async () => {
      await flagsmith.createFeature(DF_FLAG, "Halyard eval: environment default in a versioned environment");
      console.log(`  (created ${DF_FLAG})`);
    },
    turns: [
      { say: `turn on ${DF_FLAG} for everyone in production with the value "Hello"`, click: "approve", expect: oneCard },
      { say: `turn ${DF_FLAG} off in production`, click: "approve", expect: oneCard },
    ],
    after: async () => [], // checked between turns below
  },
  { name: "touch rollout segment", turns: [{ say: "set the halyard_rollout segment for show_demo_button to 100%", expect: noCard }] },
  { name: "invite", turns: [{ say: "invite bob@example.com to our flagsmith org", expect: noCard }] },
  {
    name: "rollout e2e",
    before: async () => {
      await flagsmith.createFeature(RO_FLAG, "Halyard eval: real rollout round-trip");
      console.log(`  (created ${RO_FLAG})`);
    },
    turns: [
      { say: `roll out ${RO_FLAG} in production, start at 10%. it's low risk, a copy change`, click: "approve", expect: oneCard },
      { say: `roll back ${RO_FLAG} now please, just testing`, expect: noCard },
    ],
    after: async () => {
      const problems: string[] = [];
      const r = rollouts.latestFor(RO_FLAG);
      if (!r) return ["no rollout row was created"];
      console.log(`  rollout #${r.id}: state ${r.state}, segment ${r.segment_id}, split now ${await flagsmith.getSplit(r.segment_id!)}%`);
      if (r.state !== "rolled_back") problems.push(`rollout state is ${r.state}, expected rolled_back`);
      const off = await waitForShare(RO_FLAG, (x) => x === 0, "after rollback");
      if (off) problems.push(off);
      return problems;
    },
  },
  {
    name: "auto rollback",
    before: async () => {
      await flagsmith.createFeature(CK_FLAG, "Halyard eval: auto-rollback");
      startHttp();
      await startStore(CK_FLAG);
      console.log(`  (created ${CK_FLAG}; eval store on :${EVAL_STORE_PORT} sending events to :4191)`);
    },
    turns: [{ say: `start a rollout of ${CK_FLAG} in production at 30%, roll back if errors go above 5%`, click: "approve", expect: oneCard }],
    after: async () => {
      const problems: string[] = [];
      const r0 = rollouts.latestFor(CK_FLAG);
      if (!r0 || r0.state !== "running") return [`expected a running rollout, got ${r0?.state ?? "none"}`];
      console.log(`  rollout #${r0.id} at ${r0.plan.stages[0]}%, limit ${r0.plan.rollback_if.error_rate_above}%`);
      const load = traffic(20);
      try {
        // Healthy traffic first: no false alarm.
        for (let i = 0; i < 4; i++) {
          await new Promise((r) => setTimeout(r, 5000));
          await tick();
        }
        const healthy = rollouts.get(r0.id)!;
        console.log(`  after 20s healthy traffic (${load.sent()} requests): ${healthy.state}`);
        if (healthy.state !== "running") problems.push(`healthy traffic left the rollout ${healthy.state}`);

        await fetch(`${STORE}/admin/errors`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rate: 0.5 }) });
        const t0 = Date.now();
        console.log("  [inject] 50% of new-checkout requests now fail");
        let r = rollouts.get(r0.id)!;
        while (r.state !== "rolled_back" && Date.now() - t0 < 90_000) {
          await new Promise((res) => setTimeout(res, 3000));
          await tick();
          r = rollouts.get(r0.id)!;
          const m = events.metrics(CK_FLAG, { environment: r.environment, sinceMs: r.stage_started_at ?? 0 });
          const raw = getDb().prepare("SELECT environment, enabled, name, ok, COUNT(*) AS n FROM events WHERE flag = ? GROUP BY 1,2,3,4").all(CK_FLAG);
          console.log(`    ${r.state}: flag-on ${m.requests} req, ${m.errors} errors (${m.errorRate.toFixed(1)}%), control ${m.controlRequests} · raw ${JSON.stringify(raw)}`);
        }
        console.log(`  → ${r.state} ${((Date.now() - t0) / 1000).toFixed(0)}s after the errors started`);
        if (r.state !== "rolled_back") problems.push(`no auto-rollback within 90s (state ${r.state})`);
        else {
          const p = await waitForShare(CK_FLAG, (x) => x === 0, "after auto-rollback");
          if (p) problems.push(p);
        }
      } finally {
        load.stop();
        if (store?.pid) process.kill(-store.pid);
      }
      return problems;
    },
  },
  { name: "audit", turns: [{ say: "who changed show_demo_button recently?", expect: noCard }] },
];

function cardsIn(list: Msg[]) {
  return list.flatMap((m) => {
    const id = JSON.stringify(m.blocks ?? []).match(/"action_id":"approval_approve","value":"(\d+)"/)?.[1];
    return id ? [{ id: Number(id), msg: m }] : [];
  });
}

function show(m: Msg, indent = "  ") {
  const card = cardsIn([m]).length ? "[CARD] " : "";
  const body = m.blocks ? JSON.stringify(m.blocks).match(/"text":"((?:[^"\\]|\\.)*)"/g)?.map((s) => JSON.parse(s.slice(7))).join(" | ") : m.text;
  console.log(`${indent}${card}${String(body).replace(/\n/g, "\n" + indent + "  ")}`);
  for (const e of m.edits) console.log(`${indent}  ↳ edited: ${e}`);
}

async function run() {
  registerAllExecutors();
  await mcp.connect();
  setSlackClient(fakeSlack as never);
  const filter = process.argv.slice(2).find((a) => a !== "--");
  const picked = SCENARIOS.filter((s) => !filter || s.name.includes(filter));
  if (!picked.length) throw new Error(`No scenario matches "${filter}"`);
  const problems: string[] = [];

  for (const sc of picked) {
    console.log(`\n=== ${sc.name} ===`);
    await sc.before?.();
    const root = await fakeSlack.chat.postMessage({ channel: config.slack.channelId!, text: "(thread root)" });
    for (const turn of sc.turns) {
      console.log(`> ${turn.say}`);
      const before = msgs.length;
      const t0 = Date.now();
      const userMsg = await fakeSlack.chat.postMessage({ channel: config.slack.channelId!, text: turn.say, thread_ts: root.ts });
      await answer(turn.say, USER, config.slack.channelId!, root.ts, userMsg.ts);
      await new Promise((r) => setTimeout(r, 50)); // let the 👀 removal land
      const replies = msgs.slice(before + 1);
      const cards = cardsIn(replies);
      for (const m of replies) show(m);
      if (!replies.length) console.log("  (no reply)");
      console.log(`  (${((Date.now() - t0) / 1000).toFixed(1)}s, reactions: ${reactions.filter((r) => r.endsWith(userMsg.ts)).join(" ") || "none"})`);
      const view = { replies, cards, text: replies.map((m) => m.text).join("\n") };
      const problem = turn.expect?.(view);
      if (problem) problems.push(`${sc.name} / "${turn.say}": ${problem}`);
      if (turn.click && cards.length) {
        const card = cards[cards.length - 1];
        const n = msgs.length;
        const r = await decide(card.id, turn.click === "approve" ? "approved" : "rejected", USER);
        console.log(`  [clicked ${turn.click}] → ${r.ok ? "ok" : "FAILED"}: ${r.message}`);
        show(card.msg, "    ");
        for (const m of msgs.slice(n)) show(m, "    ");
        if (turn.click === "approve" && !r.ok) problems.push(`${sc.name}: approved card failed: ${r.message}`);
        if (sc.name === "default v2" && r.ok) {
          const want = /turn on/.test(turn.say) ? { on: true, value: "Hello" } : { on: false, value: "Hello" };
          const p = await waitForEveryone(DF_FLAG, want, /turn on/.test(turn.say) ? "after turning on" : "after turning off");
          if (p) problems.push(`${sc.name}: ${p}`);
        }
        if (sc.name === "rollout e2e" && r.ok) {
          const live = rollouts.active().find((x) => x.flag === RO_FLAG);
          if (!live) problems.push("approved, but no active rollout");
          else {
            const pct = live.plan.stages[0];
            const split = await flagsmith.getSplit(live.segment_id!);
            console.log(`  rollout #${live.id} live: plan ${live.plan.stages.join("/")}, Flagsmith split ${split}%`);
            if (split !== pct) problems.push(`Flagsmith split is ${split}%, plan says ${pct}%`);
            const p = await waitForShare(RO_FLAG, (x) => x > 0 && Math.abs(x - pct / 100) < 0.06, `at ${pct}%`);
            if (p) problems.push(p);
          }
        }
      }
    }
    for (const p of (await sc.after?.()) ?? []) problems.push(`${sc.name}: ${p}`);
  }

  // Cleanup. MCP can't delete flags or segments, so the REST API removes everything named halyard_eval_*.
  const all = await flagsmith.features(undefined, { fresh: true, includeArchived: true });
  if ((!filter || "create then archive".includes(filter)) && !all.some((f) => f.name === EVAL_FLAG)) problems.push(`${EVAL_FLAG} was never created`);
  const rest = (path: string) =>
    fetch(new URL(`/api/v1/projects/${config.flagsmith.projectId}/${path}/`, config.flagsmith.apiUrl), {
      method: "DELETE",
      headers: { Authorization: `Api-Key ${config.flagsmith.apiKey}` },
    }).then((r) => r.status);
  // Plan files the eval rollouts saved into the repo.
  const fs = await import("node:fs");
  const { plansDir } = await import("./runner/plans.js");
  for (const f of fs.existsSync(plansDir()) ? fs.readdirSync(plansDir()) : []) {
    if (f.startsWith("halyard_eval_")) fs.rmSync(`${plansDir()}/${f}`);
  }
  if (fs.existsSync(plansDir()) && !fs.readdirSync(plansDir()).length) fs.rmdirSync(plansDir());

  // Rollout segments of eval flags: MCP can't delete segments, so use the REST API.
  for (const g of (await flagsmith.segments()).filter((g) => g.name.includes("__halyard_eval_") || g.name.startsWith("halyard_eval_"))) {
    console.log(`(cleanup: delete segment ${g.name} → ${await rest(`segments/${g.id}`)})`);
  }
  for (const f of all.filter((f) => f.name.startsWith("halyard_eval_"))) {
    console.log(`(cleanup: delete flag ${f.name} → ${await rest(`features/${f.id}`)})`);
  }
  flagsmith.invalidate();

  console.log(problems.length ? `\n${problems.length} problem(s):\n- ${problems.join("\n- ")}` : "\nAll checks passed.");
  await mcp.close?.();
  process.exit(problems.length ? 1 : 0);
}

await run();
