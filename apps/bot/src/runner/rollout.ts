import { config } from "../config.js";
import { kvGet, kvSet } from "../store/db.js";
import { flagsmith } from "../flagsmith/client.js";
import { backoff, sleep } from "../flagsmith/mcp.js";
import { logger } from "../log.js";
import { activity, alerts, approvals, events, rollouts } from "../store/repo.js";
import { actions, button, context, md, post, update, type Block } from "../slack/post.js";
import { cancelApproval, onReject, registerExecutor, requestApproval } from "../approvals/core.js";
import { parseDuration, type Metrics, type Rollout, type RolloutPlan } from "../types.js";
import { parsePlan, savePlan } from "./plans.js";
import { withRolloutLock, withFlagLock } from "./lock.js";
import { narrate } from "../agent/narrate.js";

const log = logger("runner");

export const stagePct = (r: Rollout, idx = r.stage_index) => (idx < 0 ? 0 : (r.plan.stages[idx] ?? 0));
export const minStageMs = (plan: RolloutPlan) => parseDuration(plan.min_time_per_stage) / Math.max(1, config.rollout.timeScale);

const ROLLBACK_ATTEMPTS = Number(process.env.ROLLBACK_ATTEMPTS ?? 5);
/** A "starting" row older than this with no start in progress was interrupted (crash/restart). */
const STARTING_STALE_MS = 2 * 60e3;
const inFlightStarts = new Set<number>();

export function fmtMetrics(m: Metrics, plan?: RolloutPlan): string {
  const parts = [
    `*Traffic:* ${m.requests} requests from ${m.users} users (last ${m.windowMin}m)`,
    `*Error rate:* ${m.errorRate.toFixed(2)}%` +
      (plan ? ` (limit ${plan.rollback_if.error_rate_above}%)` : "") +
      (m.controlErrorRate !== null ? ` · flag off: ${m.controlErrorRate.toFixed(2)}%` : ""),
  ];
  if (plan?.success_metric) {
    parts.push(`*${plan.success_metric}:* ${m.successEvents} events` + (m.successRate !== null ? ` (${m.successRate.toFixed(1)}% of users)` : ""));
  }
  return parts.join("\n");
}

function metricsFor(r: Rollout): Metrics {
  return events.metrics(r.flag, { environment: r.environment, sinceMs: r.stage_started_at ?? 0, successMetric: r.plan.success_metric });
}

const LIVE_STATES = ["running", "waiting", "paused"];

/**
 * Cancel the approval cards that belong to a rollout. The DB change happens synchronously
 * (cancelApproval decides before its first await); the Slack card edits finish in the background.
 */
function cancelRolloutApprovals(id: number, why: string, kind?: string) {
  for (const a of approvals.pending()) {
    if (Number(a.payload.rolloutId) === id && (!kind || a.kind === kind)) void cancelApproval(a, why).catch(() => {});
  }
}

/** A stage card for the current stage that is still open: pending, or approved and being executed. */
function hasOpenStageCard(r: Rollout): boolean {
  return approvals
    .open("advance_stage")
    .some((a) => Number(a.payload.rolloutId) === r.id && Number(a.payload.fromStage) === r.stage_index);
}

export function statusBlocks(r: Rollout, headline: string, extra: Block[] = []): Block[] {
  const stages = r.plan.stages.map((s, i) => (i === r.stage_index ? `*[${s}%]*` : i < r.stage_index ? `~${s}%~` : `${s}%`)).join(" → ");
  const live = ["running", "waiting", "paused"].includes(r.state);
  const caveat = kvGet(`identity_overrides_unknown:${r.id}`)
    ? [context(":warning: Flagsmith didn't say whether individual users have overrides on this flag; a rollback won't undo those.")]
    : [];
  return [
    md(`${headline}\n*${r.flag}* in _${r.environment}_ · ${stages}`),
    ...extra,
    ...caveat,
    ...(live ? [actions(button("Roll back", "rollout_rollback", String(r.id), "danger"), button("Pause", "rollout_pause", String(r.id)))] : []),
    context(`Rollout #${r.id} · state: ${r.state} · owner: ${r.owner ?? "n/a"} · strategy: ${r.plan.strategy}${r.plan.auto_advance ? " · auto-advance" : ""}`),
  ];
}

async function refreshStatus(r: Rollout, headline: string, extra: Block[] = []) {
  await update(r.slack_channel, r.slack_ts, headline, statusBlocks(r, headline, extra)).catch((e) => log.warn("status update failed", e));
}

/** Slack is best-effort: a Slack outage must never break or undo a Flagsmith change. */
async function say(text: string, opts: Parameters<typeof post>[1] = {}) {
  return post(text, opts).catch((e) => {
    log.warn("slack post failed", e);
    return null;
  });
}

/**
 * Set a split, retrying with backoff. Used for rollbacks and undo, where giving up is not an option:
 * on final failure it alerts loudly (once per rollout) with what a person must do by hand, then rethrows.
 */
async function setSplitOrAlert(r: Pick<Rollout, "id" | "flag" | "environment" | "segment_id" | "slack_ts" | "slack_channel">, pct: number, why: string) {
  let last: unknown;
  for (let attempt = 0; attempt < ROLLBACK_ATTEMPTS; attempt++) {
    if (attempt) await sleep(backoff(attempt - 1));
    try {
      await flagsmith.setSplit(r.segment_id!, pct, { attempts: 1 });
      return;
    } catch (e) {
      last = e;
      log.error(`${why}: setting ${r.flag} to ${pct}% failed (attempt ${attempt + 1}/${ROLLBACK_ATTEMPTS})`, e);
    }
  }
  const msg = (last as Error)?.message ?? String(last);
  rollouts.addEvent({ rolloutId: r.id, type: "rollback_failed", toPct: pct, actor: "halyard", reason: `${why}: ${msg}` });
  activity.log({ actor: "halyard", action: "rollback_failed", target: r.flag, summary: `${why}: could not set ${r.flag} to ${pct}% (${msg})` });
  if (alerts.raise(`rollback_failed:${r.id}`)) {
    const link = await flagsmith.dashboardLink(r.flag, r.environment);
    void say(
      `:rotating_light::rotating_light: *I could not ${pct === 0 ? "roll back" : "change"} ${r.flag}* after ${ROLLBACK_ATTEMPTS} tries: ${msg}\n` +
        (pct === 0
          ? `*Do this by hand now:* in <${link}|Flagsmith>, open *${r.flag}* in ${r.environment} and turn off or delete the override for segment #${r.segment_id} (a 0% split isn't enough: it still matches some users). I'll keep retrying every tick.`
          : `*Do this by hand if it matters:* in <${link}|Flagsmith>, set segment #${r.segment_id}'s split to ${pct}%. I'll keep retrying every tick.`),
      { thread_ts: r.slack_ts, channel: r.slack_channel },
    );
  }
  throw last;
}

// ---------- actions (all plain code) ----------
// Every action on an existing rollout runs under withRolloutLock and re-reads the row,
// so the runner tick, Slack buttons, agent tools and approvals can't interleave.

/**
 * Start a rollout. The DB row is written first ("starting"); if any Flagsmith step fails,
 * the split is put back to 0% and the row is marked failed, so nothing is ever live without
 * a rollout record watching it.
 */
export async function startRollout(planInput: RolloutPlan | Record<string, unknown>, actor: string, threadTs?: string | null): Promise<Rollout> {
  const plan = parsePlan(planInput as Record<string, unknown>);
  // Canonical names from Flagsmith, so "prod"/"production" and "New_Checkout"/"new_checkout" are one rollout,
  // and metrics/segments use the exact flag name the app reports.
  plan.environment = (await flagsmith.env(plan.environment)).name;
  // Under the flag lock: an approved Flagsmith write can't change the default between this check and the row existing.
  const { feature, r } = await withFlagLock(plan.flag, async () => {
    const feature = await flagsmith.requireFeature(plan.flag, plan.environment, { fresh: true });
    plan.flag = feature.name;
    if (feature.environment_feature_state?.enabled) {
      throw new Error(`${plan.flag} is already ON for everyone in ${plan.environment}. Turn the environment default off first so the rollout controls who gets it.`);
    }
    // A rollback only resets Halyard's own segment, so anything else that targets this flag would stay as it is.
    const { others, identityOverridesUnknown } = await flagsmith.foreignOverrides(plan.environment, feature);
    if (others.length) {
      throw new Error(`${plan.flag} already has overrides in ${plan.environment} (${others.join(", ")}). A rollback wouldn't undo those, so remove them in Flagsmith first.`);
    }
    // A scheduled version could have gone live while we looked: read the default once more before committing.
    const again = await flagsmith.requireFeature(plan.flag, plan.environment, { fresh: true });
    if (again.environment_feature_state?.enabled) throw new Error(`${plan.flag} was just turned ON for everyone in ${plan.environment}. Turn the default off first.`);
    const r = rollouts.createStarting({ plan, createdBy: actor });
    if (identityOverridesUnknown) kvSet(`identity_overrides_unknown:${r.id}`, "1");
    return { feature, r }; // unique index: one live rollout per flag+env
  });
  rollouts.update(r.id, { feature_id: feature.id });
  inFlightStarts.add(r.id);
  let segmentId: number | null = null;
  try {
    const segment = await flagsmith.findOrCreateRolloutSegment(plan.flag, plan.environment, feature.id);
    segmentId = segment.id;
    rollouts.update(r.id, { segment_id: segment.id });
    const first = plan.stages[0];
    // Override first at 0%, then raise the split: nobody sees the flag until both steps succeeded.
    await flagsmith.setSplit(segment.id, 0);
    await flagsmith.ensureSegmentOverride(plan.environment, feature.id, segment.id);
    // Last check before anyone is let in: if the default went ON meanwhile, the rollout wouldn't control exposure.
    if ((await flagsmith.requireFeature(plan.flag, plan.environment, { fresh: true })).environment_feature_state?.enabled) {
      throw new Error(`${plan.flag} was turned ON for everyone in ${plan.environment} while the rollout was starting.`);
    }
    const file = savePlan(plan);
    await flagsmith.setSplit(segment.id, first);
    if ((await flagsmith.requireFeature(plan.flag, plan.environment, { fresh: true })).environment_feature_state?.enabled) {
      throw new Error(`${plan.flag} was turned ON for everyone in ${plan.environment} while the rollout was starting.`);
    }
    rollouts.update(r.id, { state: "running", stage_index: 0, stage_started_at: Date.now() });
    rollouts.addEvent({ rolloutId: r.id, type: "started", fromPct: 0, toPct: first, actor, reason: `plan saved to ${file}` });
    activity.log({ actor, action: "rollout_started", target: plan.flag, summary: `Started ${plan.flag} at ${first}% in ${plan.environment}`, evidence: { plan, segmentId: segment.id } });
    log.info(`rollout #${r.id} ${plan.flag} started at ${first}%`);

    // The rollout gets its own top-level message: every later update lives in its thread.
    const posted = await say(`Rollout started: ${plan.flag} at ${first}%`);
    if (posted) rollouts.update(r.id, { slack_channel: posted.channel, slack_ts: posted.ts });
    const live = rollouts.get(r.id)!;
    await refreshStatus(live, `:rocket: Rollout started at *${first}%*. Plan saved to \`${file}\`.`);
    if (threadTs) await say(`:rocket: Started. Follow *${plan.flag}* in its own thread in the channel.`, { thread_ts: threadTs });
    return live;
  } catch (e) {
    await undoStart(r.id, segmentId, (e as Error).message);
    throw e;
  } finally {
    inFlightStarts.delete(r.id);
  }
}

async function undoStart(id: number, segmentId: number | null, reason: string) {
  const r = rollouts.get(id)!;
  if (segmentId) {
    try {
      await setSplitOrAlert({ ...r, segment_id: segmentId }, 0, "Undoing a failed start");
    } catch {
      return; // alerted; the row stays "starting" so reconcile retries the undo
    }
  }
  rollouts.update(id, { state: "failed" });
  rollouts.addEvent({ rolloutId: id, type: "failed", toPct: 0, actor: "halyard", reason });
  log.warn(`rollout #${id} ${r.flag} failed to start and was undone: ${reason}`);
}

/** Rollouts stuck in "starting" (the process died mid-start): put them back to 0% and mark failed. */
export async function reconcileStarting() {
  for (const r of rollouts.starting()) {
    if (inFlightStarts.has(r.id) || Date.now() - r.created_at < STARTING_STALE_MS) continue;
    await undoStart(r.id, r.segment_id, "start was interrupted").catch((e) => log.error(`reconcile #${r.id} failed`, e));
  }
}

// ----- advance / complete -----

export function advance(id: number, actor: string, reason = "approved", expectedStage?: number): Promise<string> {
  return withRolloutLock(id, () => advanceLocked(id, actor, reason, expectedStage));
}

async function advanceLocked(id: number, actor: string, reason: string, expectedStage?: number): Promise<string> {
  const r = rollouts.get(id);
  if (!r) throw new Error(`rollout #${id} not found`);
  if (r.rollback_pending) throw new Error(`${r.flag} has a rollback in progress; not advancing`);
  if (!["running", "waiting"].includes(r.state)) throw new Error(`rollout #${id} is ${r.state}`);
  if (expectedStage !== undefined && r.stage_index !== expectedStage) return "Stage already changed, nothing to do";
  const next = r.stage_index + 1;
  if (next >= r.plan.stages.length) return completeLocked(r, actor);
  const from = stagePct(r);
  const to = r.plan.stages[next];
  await flagsmith.setSplit(r.segment_id!, to);
  rollouts.update(id, { stage_index: next, stage_started_at: Date.now(), state: "running" });
  cancelRolloutApprovals(id, "stage already moved", "advance_stage"); // e.g. a duplicate card for the old stage
  rollouts.addEvent({ rolloutId: id, type: "advanced", fromPct: from, toPct: to, actor, reason });
  activity.log({ actor, action: "rollout_advanced", target: r.flag, summary: `${r.flag}: ${from}% → ${to}%` });
  const updated = rollouts.get(id)!;
  void refreshStatus(updated, `:arrow_up: Moved to *${to}%* (${actor === "halyard" ? "auto-advance" : `approved by <@${actor}>`}).`);
  void say(`:arrow_up: *${r.flag}* ${from}% → *${to}%*`, { thread_ts: r.slack_ts, channel: r.slack_channel });
  return `${r.flag} moved ${from}% → ${to}%`;
}

async function completeLocked(r: Rollout, actor: string): Promise<string> {
  rollouts.update(r.id, { state: "completed" });
  rollouts.addEvent({ rolloutId: r.id, type: "completed", fromPct: stagePct(r), toPct: 100, actor });
  activity.log({ actor, action: "rollout_completed", target: r.flag, summary: `${r.flag} fully rolled out in ${r.environment}` });
  cancelRolloutApprovals(r.id, "rollout completed");
  const updated = rollouts.get(r.id)!;
  void refreshStatus(updated, `:white_check_mark: *${r.flag}* is at 100%. Rollout complete. I'll suggest cleanup after ${r.plan.stale_after_full_rollout}.`);
  void say(`:tada: *${r.flag}* fully rolled out in ${r.environment}.`, { thread_ts: r.slack_ts, channel: r.slack_channel });
  return `${r.flag} completed at 100%`;
}

// ----- rollback -----

/**
 * Allowed without approval: it only reduces risk.
 * The request is recorded first (rollback_pending), outside the lock, so it blocks any queued advance
 * and survives failures: every tick retries it until Flagsmith confirms 0%.
 */
export async function rollback(id: number, actor: string, reason: string, evidence?: unknown): Promise<string> {
  const r = rollouts.get(id);
  if (!r) throw new Error(`rollout #${id} not found`);
  if (!LIVE_STATES.includes(r.state)) return `${r.flag} is already ${r.state}`;
  rollouts.requestRollback(id, actor, reason);
  return withRolloutLock(id, () => rollbackLocked(id, evidence));
}

async function rollbackLocked(id: number, evidence?: unknown): Promise<string> {
  const r = rollouts.get(id)!;
  const pending = rollouts.pendingRollback(r);
  if (!pending) return `${r.flag} is ${r.state}`;
  if (!LIVE_STATES.includes(r.state)) {
    rollouts.update(id, { rollback_pending: null });
    return `${r.flag} is already ${r.state}`;
  }
  const { actor, reason } = pending;
  const from = stagePct(r);
  const t0 = Date.now();
  await setSplitOrAlert(r, 0, "Rollback"); // throws after retries+alert; rollback_pending stays set
  const tookMs = Date.now() - t0;
  rollouts.update(id, { state: "rolled_back", rollback_pending: null });
  alerts.resolve(`rollback_failed:${id}`);
  rollouts.addEvent({ rolloutId: id, type: "rolled_back", fromPct: from, toPct: 0, actor, reason, evidence });
  activity.log({ actor, action: "rollback", target: r.flag, summary: `${r.flag} rolled back ${from}% → 0%: ${reason}`, evidence });
  cancelRolloutApprovals(id, "rollout was rolled back");
  const updated = rollouts.get(id)!;
  const who = actor === "halyard" ? "automatically" : `by <@${actor}>`;
  void refreshStatus(updated, `:rotating_light: Rolled back ${who} to *0%* in ${(tookMs / 1000).toFixed(1)}s. ${reason}`);
  // Slack and the LLM summary run after the lock is released: a slow Slack must never delay the next rollout action.
  void (async () => {
    const p = await say(`:rotating_light: *${r.flag}* rolled back ${from}% → 0% ${who}.\n${reason}`, { thread_ts: r.slack_ts, channel: r.slack_channel });
    const recentChanges = await flagsmith.auditLog({ sinceIso: new Date(Date.now() - 60 * 60e3).toISOString(), limit: 10 }).catch(() => []);
    const text = await narrate("rollback", {
      flag: r.flag,
      environment: r.environment,
      stageBefore: from,
      reason,
      evidence,
      rolloutStartedAt: new Date(r.created_at).toISOString(),
      stageStartedAt: r.stage_started_at ? new Date(r.stage_started_at).toISOString() : null,
      rolloutHistory: rollouts.events(id),
      recentChanges,
    });
    if (text) await say(text, { thread_ts: p?.ts ?? r.slack_ts, channel: r.slack_channel });
  })().catch((e) => log.warn("rollback summary failed", e));
  // The segment is off now; make sure nothing else keeps the flag on for everyone.
  void flagsmith
    .feature(r.flag, r.environment, { fresh: true })
    .then((f) => {
      if (f?.environment_feature_state?.enabled)
        return say(`:rotating_light: *${r.flag}* is rolled back, but it's still ON by default in ${r.environment}, so everyone still gets it. Turn the default off in Flagsmith now.`, { thread_ts: r.slack_ts, channel: r.slack_channel });
    })
    .catch((e) => log.warn("post-rollback check failed", e));
  return `${r.flag} rolled back to 0%`;
}

// ----- pause / resume -----

/** Allowed without approval: holds at the current percentage. */
export function pause(id: number, actor: string, reason = "paused"): Promise<string> {
  return withRolloutLock(id, () => pauseLocked(id, actor, reason));
}

export async function pauseLocked(id: number, actor: string, reason: string): Promise<string> {
  const r = rollouts.get(id);
  if (!r) throw new Error(`rollout #${id} not found`);
  if (!["running", "waiting"].includes(r.state)) return `${r.flag} is ${r.state}`;
  rollouts.update(id, { state: "paused" });
  rollouts.addEvent({ rolloutId: id, type: "paused", fromPct: stagePct(r), toPct: stagePct(r), actor, reason });
  activity.log({ actor, action: "rollout_paused", target: r.flag, summary: `${r.flag} paused at ${stagePct(r)}%: ${reason}` });
  void refreshStatus(rollouts.get(id)!, `:double_vertical_bar: Paused at *${stagePct(r)}%* by ${actor === "halyard" ? "Halyard" : `<@${actor}>`}. ${reason}`, [
    actions(button("Resume", "rollout_resume", String(id), "primary")),
  ]);
  return `${r.flag} paused at ${stagePct(r)}%`;
}

export function resume(id: number, actor: string): Promise<string> {
  return withRolloutLock(id, async () => {
    const r = rollouts.get(id);
    if (!r || r.state !== "paused") throw new Error(`rollout #${id} is not paused`);
    if (r.rollback_pending) throw new Error(`${r.flag} has a rollback in progress`);
    rollouts.update(id, { state: "running", stage_started_at: Date.now() });
    rollouts.addEvent({ rolloutId: id, type: "resumed", fromPct: stagePct(r), toPct: stagePct(r), actor });
    void refreshStatus(rollouts.get(id)!, `:arrow_forward: Resumed at *${stagePct(r)}%* by <@${actor}>.`);
    return `${r.flag} resumed`;
  });
}

// ---------- the tick ----------

/** Evaluate one rollout. Takes the lock and re-reads the row, so a stale list from tick() can't act on old state. */
export function evaluate(r: Rollout | number): Promise<void> {
  const id = typeof r === "number" ? r : r.id;
  return withRolloutLock(id, () => evaluateLocked(id));
}

async function evaluateLocked(id: number): Promise<void> {
  const r = rollouts.get(id);
  if (!r) return;
  // An owed rollback comes first, in any live state (including paused), and nothing else happens until it lands.
  if (r.rollback_pending) {
    if (LIVE_STATES.includes(r.state)) await rollbackLocked(id);
    else rollouts.update(id, { rollback_pending: null });
    return;
  }
  if (!["running", "waiting"].includes(r.state)) return;
  const m = metricsFor(r);
  const limit = r.plan.rollback_if.error_rate_above;
  if (m.requests >= config.rollout.minSamples && m.errorRate > limit) {
    rollouts.requestRollback(id, "halyard", `Error rate ${m.errorRate.toFixed(2)}% crossed the ${limit}% limit (${m.errors}/${m.requests} requests at ${stagePct(r)}%).`);
    await rollbackLocked(id, m);
    return;
  }
  if (r.state === "waiting") {
    // A card should be waiting for a person. If posting it failed earlier, post it again.
    if (!hasOpenStageCard(r)) postStageApproval(r, m);
    return;
  }
  const elapsed = Date.now() - (r.stage_started_at ?? r.created_at);
  if (elapsed < minStageMs(r.plan)) return;
  if (m.requests < config.rollout.minSamples) return; // not enough evidence yet: hold quietly

  if (r.stage_index >= r.plan.stages.length - 1) {
    await completeLocked(r, "halyard");
    return;
  }
  if (r.plan.auto_advance) {
    await advanceLocked(r.id, "halyard", `auto-advance: ${fmtMetrics(m)}`);
    return;
  }
  rollouts.update(r.id, { state: "waiting" });
  postStageApproval(rollouts.get(r.id)!, m);
}

/** Creates the card row synchronously (so no duplicate gets posted) and posts it without holding the lock. */
function postStageApproval(r: Rollout, m: Metrics) {
  void requestStageApproval(r, m).catch((e) => log.warn(`stage card for #${r.id} not posted; will retry next tick`, e));
}

async function requestStageApproval(r: Rollout, m: Metrics) {
  const next = r.plan.stages[r.stage_index + 1];
  const elapsed = Date.now() - (r.stage_started_at ?? r.created_at);
  await requestApproval({
    kind: "advance_stage",
    payload: { rolloutId: r.id, flag: r.flag, toPct: next, fromStage: r.stage_index },
    summary: `*${r.flag}* has been at ${stagePct(r)}% for ${Math.round(elapsed / 60e3)}m. Move to *${next}%*?`,
    details: [md(fmtMetrics(m, r.plan))],
    requestedBy: "halyard",
    threadTs: r.slack_ts,
    channel: r.slack_channel,
    approveLabel: `Next stage (${next}%)`,
    rejectLabel: "Hold",
    extraButtons: [button("Roll back", "rollout_rollback", String(r.id), "danger")],
  });
  void refreshStatus(r, `:hourglass: Waiting for approval to move to *${next}%*.`, [md(fmtMetrics(m, r.plan))]);
}

let ticking = false;
export async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await reconcileStarting();
    // In parallel: each rollout has its own lock, so one slow rollout can't hold up another's rollback.
    await Promise.all(rollouts.active().map(({ id }) => evaluate(id).catch((e) => log.error(`tick failed for rollout #${id}`, e))));
  } finally {
    ticking = false;
  }
}

// ---------- approval wiring (called explicitly from approvals/registry.ts) ----------
export function registerRolloutExecutors() {
  registerExecutor("start_rollout", async (payload, { approvedBy, approval }) => {
    const r = await startRollout(payload.plan as Record<string, unknown>, approvedBy, approval.thread_ts);
    return `Rollout #${r.id} started at ${r.plan.stages[0]}%`;
  });
  registerExecutor("advance_stage", async (payload, { approvedBy }) => advance(Number(payload.rolloutId), approvedBy, "approved", Number(payload.fromStage)));
  onReject("advance_stage", async (payload, { approvedBy }) =>
    withRolloutLock(Number(payload.rolloutId), async () => {
      const r = rollouts.get(Number(payload.rolloutId));
      if (r && r.state === "waiting" && !r.rollback_pending) await pauseLocked(r.id, approvedBy, "Held instead of moving to the next stage. Press Resume to continue.");
      return "held";
    }),
  );
}
