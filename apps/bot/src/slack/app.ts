import { App, LogLevel } from "@slack/bolt";
import { config } from "../config.js";
import { logger } from "../log.js";
import { approvals, decisions, rollouts, threads } from "../store/repo.js";
import { cancelApproval, clickMatchesCard, decide, requestApproval } from "../approvals/core.js";
import { runAgent, ROLLOUT_DRAFT_INSTRUCTIONS } from "../agent/loop.js";
import { isUnavailable } from "../agent/llm.js";
import { parsePlan, planToYaml } from "../runner/plans.js";
import { pause, resume, rollback, stagePct } from "../runner/rollout.js";
import { flagsmith } from "../flagsmith/client.js";
import { checkin, daily } from "../checks/run.js";
import { code, md, post, react, setSlackClient, toMrkdwn, update } from "./post.js";

const log = logger("slack");

const HELP = `*Halyard* · AI release manager for Flagsmith
• \`/rollout <flag> [environment] [notes]\`: draft a rollout plan for approval
• \`@Halyard <question>\`: ask anything, e.g. _which checkout does user 123 get?_
• \`/halyard status\`: active rollouts
• \`/halyard cleanup\`: run the stale-flag scan now
• \`/halyard checkin\`: run the drift check now
• \`/halyard revisit <flag>\`: forget a Keep/Snooze decision`;

/** What to tell a person when the agent couldn't finish. Provider errors are noise to them; the log keeps the detail. */
export function failureText(e: unknown): string {
  if (isUnavailable(e))
    return "My AI model is overloaded or unreachable right now, so I can't answer. Try again in a minute. Running rollouts are unaffected: their health checks and auto-rollback don't use the model.";
  return `I couldn't answer that: ${(e as Error).message}`;
}

/** Run the agent on a question. `messageTs` is the message to mark with 👀 while the agent works. */
export async function answer(question: string, user: string, channel: string, threadTs: string, messageTs: string = threadTs) {
  const key = `${channel}:${threadTs}`;
  const history = threads.recent(key);
  threads.add(key, "user", question);
  const eyes = react(channel, messageTs, "eyes");
  try {
    const res = await runAgent({ prompt: question, history, ctx: { user, channel, threadTs } });
    threads.add(key, "assistant", res.text || "(posted an approval card)");
    if (res.text) await post(toMrkdwn(res.text), { channel, thread_ts: threadTs });
  } catch (e) {
    log.error("agent failed", e);
    await post(`:warning: ${failureText(e)}`, { channel, thread_ts: threadTs });
  } finally {
    void eyes.then(() => react(channel, messageTs, "eyes", true));
  }
}

function editModal(approvalId: number, cardTs: string, yaml: string) {
  return {
    type: "modal",
    callback_id: "edit_plan",
    private_metadata: `${approvalId}:${cardTs}`,
    title: { type: "plain_text", text: "Edit rollout plan" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      {
        type: "input",
        block_id: "plan",
        label: { type: "plain_text", text: "Plan (YAML)" },
        element: { type: "plain_text_input", action_id: "yaml", multiline: true, initial_value: yaml },
      },
    ],
  };
}

export function createSlackApp(): App {
  const app = new App({
    token: config.slack.botToken,
    appToken: config.slack.appToken,
    socketMode: true,
    logLevel: LogLevel.WARN,
    // The default client retries for ~30 minutes with no timeout. Halyard's Slack calls are best-effort.
    clientOptions: { timeout: 10_000, retryConfig: { retries: 2, factor: 2, minTimeout: 500, maxTimeout: 2_000 } },
  });
  setSlackClient(app.client);

  // ---------- commands ----------
  app.command("/rollout", async ({ command, ack, respond }) => {
    await ack();
    const [flag, envName, ...rest] = command.text.trim().split(/\s+/);
    if (!flag) {
      await respond("Usage: `/rollout <flag> [environment] [notes]`");
      return;
    }
    const channel = command.channel_id;
    const root = await post(`:clipboard: <@${command.user_id}> asked for a rollout plan for *${flag}*. Drafting…`, { channel });
    const threadTs = root?.ts ?? null;
    const extra = [envName ? `Target environment: ${envName}.` : "", rest.length ? `Notes from the user: ${rest.join(" ")}` : ""].join(" ");
    const eyes = react(channel, threadTs, "eyes");
    try {
      const res = await runAgent({ prompt: ROLLOUT_DRAFT_INSTRUCTIONS(flag, extra), ctx: { user: command.user_id, channel, threadTs } });
      if (res.text) await post(toMrkdwn(res.text), { channel, thread_ts: threadTs });
    } catch (e) {
      log.error("plan draft failed", e);
      await post(`:warning: Couldn't draft a plan. ${failureText(e)}`, { channel, thread_ts: threadTs });
    } finally {
      void eyes.then(() => react(channel, threadTs, "eyes", true));
    }
  });

  app.command("/halyard", async ({ command, ack, respond }) => {
    await ack();
    const [sub, ...args] = command.text.trim().split(/\s+/);
    switch ((sub || "help").toLowerCase()) {
      case "help":
        await respond(HELP);
        return;
      case "status": {
        const list = rollouts.active();
        await respond(
          list.length
            ? list.map((r) => `• *${r.flag}* (${r.environment}): ${r.state} at ${stagePct(r)}% · stages ${r.plan.stages.join("/")} · #${r.id}`).join("\n")
            : "No active rollouts.",
        );
        return;
      }
      case "revisit": {
        if (!args[0]) return void (await respond("Usage: `/halyard revisit <flag>`"));
        decisions.clear(args[0]);
        await respond(`OK, I'll consider *${args[0]}* for cleanup again.`);
        return;
      }
      case "cleanup":
        await respond("Running the cleanup scan…");
        await daily().catch((e) => respond(`:warning: ${(e as Error).message}`));
        return;
      case "checkin": {
        const r = await checkin().catch((e) => ({ findings: [`error: ${(e as Error).message}`] }));
        await respond(r.findings.length ? `Found ${r.findings.length} new item(s); posted above.` : "Nothing new needs attention.");
        return;
      }
      default: {
        const root = await post(`<@${command.user_id}> asked: ${command.text}`, { channel: command.channel_id });
        if (root) await answer(command.text, command.user_id, root.channel, root.ts);
      }
    }
  });

  // ---------- conversation ----------
  app.event("app_mention", async ({ event }) => {
    const text = (event.text ?? "").replace(/<@[A-Z0-9]+>/g, "").trim();
    if (!text) return;
    await answer(text, event.user ?? "unknown", event.channel, event.thread_ts ?? event.ts, event.ts);
  });

  app.message(async ({ message }) => {
    const m = message as { channel_type?: string; subtype?: string; bot_id?: string; text?: string; user?: string; channel: string; ts: string; thread_ts?: string };
    if (m.channel_type !== "im" || m.subtype || m.bot_id || !m.text) return;
    await answer(m.text, m.user ?? "unknown", m.channel, m.thread_ts ?? m.ts, m.ts);
  });

  // ---------- approvals ----------
  /** The approval id in a button is only trusted if the click came from the message that approval was posted as. */
  const fromItsCard = (id: number, body: unknown): boolean => {
    const ok = clickMatchesCard(approvals.get(id), (body as { container?: { message_ts?: string; channel_id?: string } }).container);
    if (!ok) log.warn(`ignored click for approval #${id}: it didn't come from that approval's card`);
    return ok;
  };

  app.action("approval_approve", async ({ ack, action, body }) => {
    await ack();
    const id = Number((action as { value: string }).value);
    if (!fromItsCard(id, body)) return;
    const res = await decide(id, "approved", body.user.id);
    if (!res.ok) log.warn(`approve #${id}: ${res.message}`);
  });

  app.action("approval_reject", async ({ ack, action, body }) => {
    await ack();
    const id = Number((action as { value: string }).value);
    if (!fromItsCard(id, body)) return;
    await decide(id, "rejected", body.user.id);
  });

  app.action("approval_edit", async ({ ack, action, body, client }) => {
    await ack();
    const id = Number((action as { value: string }).value);
    if (!fromItsCard(id, body)) return;
    const a = approvals.get(id);
    if (!a || a.status !== "pending" || a.kind !== "start_rollout") return;
    await client.views.open({
      trigger_id: (body as { trigger_id: string }).trigger_id,
      view: editModal(a.id, a.slack_ts!, planToYaml(parsePlan(a.payload.plan as Record<string, unknown>))) as never,
    });
  });

  app.view("edit_plan", async ({ ack, view, body }) => {
    // The modal carries the card it was opened from; a reused approval id with a different card is ignored.
    const [idStr, cardTs] = view.private_metadata.split(":");
    const id = Number(idStr);
    if (approvals.get(id)?.slack_ts !== cardTs) {
      await ack({ response_action: "errors", errors: { plan: "This plan card is no longer current." } });
      return;
    }
    const yaml = view.state.values.plan.yaml.value ?? "";
    let plan;
    try {
      plan = parsePlan(yaml);
    } catch (e) {
      await ack({ response_action: "errors", errors: { plan: String((e as Error).message).slice(0, 150) } });
      return;
    }
    await ack();
    const a = approvals.get(id);
    if (!a || a.status !== "pending") return;
    // Never change what an existing card approves: cancel it (atomically) and post the edited plan as a new card.
    if (!approvals.decide(a.id, "cancelled", body.user.id)) return;
    const replacement = await requestApproval({
      kind: "start_rollout",
      payload: { flag: plan.flag, plan },
      summary: `Roll out *${plan.flag}* in _${plan.environment}_: ${plan.stages.join("% → ")}%. Edited by <@${body.user.id}>.`,
      details: [md(code(planToYaml(plan)))],
      requestedBy: `<@${body.user.id}>`,
      threadTs: a.thread_ts ?? a.slack_ts,
      channel: a.slack_channel,
      editable: true,
      rejectLabel: "Cancel",
    }).catch((e) => {
      log.error("couldn't post the edited plan", e);
      return null;
    });
    const note = replacement
      ? `:pencil2: Replaced by an edited plan from <@${body.user.id}> (see below).`
      : `:warning: <@${body.user.id}>'s edited plan couldn't be posted, so this card is cancelled. Ask me for the rollout again.`;
    await update(a.slack_channel, a.slack_ts, note, [md(note)]).catch(() => {});
  });

  // ---------- rollout controls (reduce risk: no approval needed) ----------
  app.action("rollout_rollback", async ({ ack, action, body }) => {
    await ack();
    const id = Number((action as { value: string }).value);
    await rollback(id, body.user.id, "Manual rollback from Slack.").catch((e) => log.error("rollback failed", e));
  });
  app.action("rollout_pause", async ({ ack, action, body }) => {
    await ack();
    await pause(Number((action as { value: string }).value), body.user.id, "Paused from Slack.").catch((e) => log.error("pause failed", e));
  });
  app.action("rollout_resume", async ({ ack, action, body }) => {
    await ack();
    await resume(Number((action as { value: string }).value), body.user.id).catch((e) => log.error("resume failed", e));
  });

  // ---------- cleanup / drift extras ----------
  app.action("cleanup_snooze", async ({ ack, action, body }) => {
    await ack();
    const flag = (action as { value: string }).value;
    decisions.set(flag, "snoozed", body.user.id, { until: Date.now() + 14 * 86400e3 });
    const a = approvals.pendingFor("open_cleanup_pr", "flag", flag);
    if (a) await cancelApproval(a, `snoozed for 2 weeks by <@${body.user.id}>`);
  });
  app.action("drift_restore", async ({ ack, action, body }) => {
    await ack();
    // The click is the human approval for this one action.
    const featureId = Number((action as { value: string }).value);
    const clickedTs = (body as { container?: { message_ts?: string } }).container?.message_ts;
    const a = approvals.pending().find((x) => x.kind === "open_cleanup_pr" && Number(x.payload.driftRestoreFeatureId) === featureId && x.slack_ts === clickedTs);
    // Only from that card, and only once: claim the card before writing to Flagsmith.
    if (!a || !fromItsCard(a.id, body) || !approvals.decide(a.id, "cancelled", body.user.id)) return;
    try {
      await flagsmith.setArchived(featureId, false);
      await update(a.slack_channel, a.slack_ts, "Flag restored", [md(`:white_check_mark: Restored in Flagsmith by <@${body.user.id}>.`)]).catch(() => {});
    } catch (e) {
      await post(`:warning: Couldn't restore the flag: ${(e as Error).message}`, { thread_ts: a.slack_ts, channel: a.slack_channel });
    }
  });

  app.error(async (e) => log.error("bolt error", e));
  return app;
}
