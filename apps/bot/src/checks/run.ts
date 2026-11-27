import { config } from "../config.js";
import { flagsmith } from "../flagsmith/client.js";
import { scanFlagUsages } from "../code/refs.js";
import { logger } from "../log.js";
import { alerts, approvals, decisions, rollouts, activity } from "../store/repo.js";
import { kvGet, kvSet } from "../store/db.js";
import { onReject, registerExecutor, requestApproval } from "../approvals/core.js";
import { button, context, md, post } from "../slack/post.js";
import { narrate } from "../agent/narrate.js";
import { stagePct, pause } from "../runner/rollout.js";
import { withRolloutLock } from "../runner/lock.js";
import { codeDrift, describe, driftKey, rolloutDrift, type Drift } from "./drift.js";
import { findStale } from "./stale.js";
import { getDb } from "../store/db.js";
import type { Rollout } from "../types.js";

const log = logger("checks");
const STALE_DAYS = Number(process.env.STALE_DAYS ?? 30);

function rememberSeen(names: string[]): Set<string> {
  const seen = new Set<string>(JSON.parse(kvGet("seen_flags") ?? "[]") as string[]);
  for (const n of names) seen.add(n);
  kvSet("seen_flags", JSON.stringify([...seen]));
  return seen;
}

/** Collect drift findings (plain code). */
export async function collectDrift(): Promise<Drift[]> {
  const envName = config.flagsmith.defaultEnvironment;
  const features = await flagsmith.features(envName, { includeArchived: true });
  const seen = rememberSeen(features.map((f) => f.name));
  const refs = await scanFlagUsages();
  const out = codeDrift(refs, features, seen);
  const byName = new Map(features.map((f) => [f.name, f]));
  for (const r of rollouts.active()) {
    if (r.state === "paused" || !r.segment_id) continue;
    let split: number | null = null;
    try {
      split = await flagsmith.getSplit(r.segment_id);
    } catch (e) {
      // Only a rule-shape mismatch is drift; a failed read (403/404/outage) is logged, not reported as changed rules.
      if (/didn't write|percentage-split rules/.test((e as Error).message)) out.push({ type: "segment_rules_changed", flag: r.flag, rollout: r });
      else log.warn(`couldn't read the rollout segment of ${r.flag}`, e);
    }
    // Fresh read: this decides whether to pause a rollout.
    const f = await flagsmith.feature(r.flag, r.environment, { fresh: true }).catch(() => byName.get(r.flag));
    out.push(...rolloutDrift(r, split, f?.environment_feature_state?.enabled, stagePct(r)));
  }
  return out;
}

async function raiseDrift(d: Drift) {
  const text = describe(d);
  if (d.type === "manual_split_change") {
    if (approvals.pendingFor("adopt_change", "rolloutId", d.rollout.id)) return;
    await requestApproval({
      kind: "adopt_change",
      payload: { rolloutId: d.rollout.id, flag: d.flag, actual: d.actual, expected: d.expected },
      summary: text + ` *Adopt* keeps ${d.actual}% and pauses the plan; *Revert* puts it back to ${d.expected}%.`,
      requestedBy: "halyard",
      threadTs: d.rollout.slack_ts,
      channel: d.rollout.slack_channel,
      approveLabel: "Adopt change",
      rejectLabel: "Revert",
    });
    return;
  }
  if (d.type === "default_turned_on") {
    await post(`:warning: ${text} I've paused the plan. Turn the default back off and press Resume to continue.`, { thread_ts: d.rollout.slack_ts, channel: d.rollout.slack_channel });
    await pause(d.rollout.id, "halyard", "Environment default was turned on outside the plan");
    return;
  }
  if (d.type === "archived_in_code") {
    await requestApproval({
      kind: "open_cleanup_pr",
      payload: { flag: d.flag, keep: "off", driftRestoreFeatureId: d.featureId },
      summary: `${text}\n*Open cleanup PR* removes the check (keeping the off path). Or restore it: *Restore flag*.`,
      requestedBy: "halyard",
      approveLabel: "Open cleanup PR",
      rejectLabel: "Ignore",
      extraButtons: [button("Restore flag", "drift_restore", String(d.featureId))],
    });
    return;
  }
  if (d.type === "deleted_in_code") {
    await requestApproval({
      kind: "open_cleanup_pr",
      payload: { flag: d.flag, keep: "off" },
      summary: `${text}\n*Open cleanup PR* removes the check, keeping the off path. Deleted flags can't be restored from here: recreate it in the dashboard if it should stay.`,
      requestedBy: "halyard",
      approveLabel: "Open cleanup PR",
      rejectLabel: "Ignore",
    });
    return;
  }
  await post(`:mag: ${text}`, { blocks: [md(`:mag: ${text}`), context("Drift check · I'll mention it again only if it changes")] });
}

/** Every 15 minutes: cheap plain-code checks; only bother people (and the LLM) when something is new. */
export async function checkin(): Promise<{ findings: string[] }> {
  const drift = await collectDrift();
  const active = new Set<string>();
  const fresh: Drift[] = [];
  for (const d of drift) {
    const key = driftKey(d);
    active.add(key);
    if (alerts.raise(key)) fresh.push(d);
  }
  alerts.resolveMissing("drift:", active);

  for (const d of fresh) await raiseDrift(d).catch((e) => log.error(`raise ${driftKey(d)} failed`, e));

  // Rollouts waiting on a person for a long time: nudge once per stage (reminders also run separately).
  const stuck: Rollout[] = rollouts
    .active()
    .filter((r) => r.state === "waiting" && Date.now() - (r.stage_started_at ?? 0) > 4 * 3600e3)
    .filter((r) => alerts.raise(`stuck:${r.id}:${r.stage_index}`));

  const findings = [...fresh.map(describe), ...stuck.map((r) => `${r.flag} rollout is waiting for approval`)];
  if (stuck.length) {
    const note = await narrate("checkin", { stuckRollouts: stuck.map((r) => ({ flag: r.flag, at: stagePct(r), waitingSince: new Date(r.stage_started_at ?? 0).toISOString() })) });
    await post(note ?? `:hourglass: Waiting on approval for: ${stuck.map((r) => `*${r.flag}*`).join(", ")}. I won't move them forward without a person.`);
  }
  if (findings.length) log.info(`check-in: ${findings.length} new finding(s)`);
  return { findings };
}

/** Every morning: stale flags (one card each) + drift recap. */
export async function daily(): Promise<{ stale: number }> {
  const envName = config.flagsmith.defaultEnvironment;
  const features = await flagsmith.features(envName);
  const completed = getDb().prepare("SELECT id FROM rollouts WHERE state = 'completed'").all() as { id: number }[];
  let doneExperiments = new Set<number>();
  try {
    doneExperiments = new Set((await flagsmith.experiments(envName)).filter((x) => x.status === "completed").map((x) => x.feature));
  } catch {
    /* experiments may not be enabled */
  }
  const stale = findStale({
    features,
    completedRollouts: completed.map((c) => rollouts.get(c.id)!).filter(Boolean),
    completedExperimentFeatureIds: doneExperiments,
    staleDays: STALE_DAYS,
    now: Date.now(),
  }).filter((s) => !decisions.suppressed(s.flag) && !approvals.pendingFor("open_cleanup_pr", "flag", s.flag));

  const intro = await narrate("daily", { staleCount: stale.length, stale, totalFlags: features.length });
  await post(intro ?? `:broom: *Daily flag cleanup*: ${stale.length} flag(s) look stale out of ${features.length}.`);
  for (const s of stale) {
    await requestApproval({
      kind: "open_cleanup_pr",
      payload: { flag: s.flag, keep: s.keep, owner: s.ownerHint ?? null, fromDaily: true },
      summary: `*${s.flag}*: ${s.reason}. *Remove* opens a PR that deletes the flag check and keeps the *${s.keep}* path.`,
      requestedBy: "halyard",
      approveLabel: "Remove",
      rejectLabel: "Keep",
      extraButtons: [button("Snooze 2 weeks", "cleanup_snooze", s.flag)],
    });
  }
  await checkin();
  return { stale: stale.length };
}

/** Pending approvals never proceed on their own; remind instead. */
export async function remind(): Promise<void> {
  const every = config.timers.reminderMin * 60e3;
  for (const a of approvals.pending()) {
    const last = a.last_reminded_at ?? a.created_at;
    if (Date.now() - last < every || a.reminders >= 3) continue;
    await post(`:bell: Still waiting on a decision: ${a.summary.split("\n")[0]}`, { thread_ts: a.slack_ts, channel: a.slack_channel });
    approvals.reminded(a.id);
  }
}

// ---------- approval wiring (called explicitly from approvals/registry.ts) ----------
export function registerCheckExecutors() {
  // Adopt/Revert only make sense while the rollout is still live and nothing else moved it meanwhile.
  const stillApplies = (r: Rollout | undefined, payload: Record<string, unknown>): r is Rollout =>
    !!r && ["running", "waiting", "paused"].includes(r.state) && !r.rollback_pending && r.segment_id !== null && stagePct(r) === Number(payload.expected);

  registerExecutor("adopt_change", async (payload, { approvedBy }) =>
    withRolloutLock(Number(payload.rolloutId), async () => {
      const r = rollouts.get(Number(payload.rolloutId));
      if (!stillApplies(r, payload)) return "Rollout already moved on; nothing to adopt";
      // Adopt: keep the manual percentage, pause the plan so the runner doesn't fight it.
      rollouts.update(r.id, { state: "paused" });
      rollouts.addEvent({ rolloutId: r.id, type: "adopted", fromPct: Number(payload.expected), toPct: Number(payload.actual), actor: approvedBy });
      return `Kept ${payload.actual}% and paused the plan for ${r.flag}`;
    }),
  );
  onReject("adopt_change", async (payload, { approvedBy }) =>
    withRolloutLock(Number(payload.rolloutId), async () => {
      const r = rollouts.get(Number(payload.rolloutId));
      if (!stillApplies(r, payload)) return "Rollout already moved on; nothing to revert";
      try {
        await flagsmith.setSplit(r.segment_id!, Number(payload.expected));
      } catch (e) {
        alerts.resolve(`drift:manual_split_change:${r.flag}:${payload.actual}`); // next check-in asks again
        throw e;
      }
      rollouts.addEvent({ rolloutId: r.id, type: "reverted", fromPct: Number(payload.actual), toPct: Number(payload.expected), actor: approvedBy });
      activity.log({ actor: approvedBy, action: "revert_change", target: r.flag, summary: `${r.flag} reverted to ${payload.expected}% (was changed to ${payload.actual}% outside the plan)` });
      await post(`:leftwards_arrow_with_hook: *${r.flag}* reverted to ${payload.expected}% by <@${approvedBy}>.`, { thread_ts: r.slack_ts, channel: r.slack_channel }).catch(() => null);
      return "reverted";
    }),
  );
  registerExecutor("archive_flag", async (payload) => {
    const f = await flagsmith.requireFeature(String(payload.flag));
    await flagsmith.setArchived(f.id, true);
    return `Archived ${f.name} in Flagsmith (undo: Archived filter in the dashboard)`;
  });
  registerExecutor("unarchive_flag", async (payload) => {
    await flagsmith.setArchived(Number(payload.featureId), false);
    return `Restored ${payload.flag} in Flagsmith`;
  });
}
