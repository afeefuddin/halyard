import { z } from "zod";
import { config } from "../config.js";
import { flagsmith, ROLLOUT_SEGMENT_PREFIX, type Feature } from "../flagsmith/client.js";
import { activity, approvals, decisions, events, rollouts } from "../store/repo.js";
import { findReferences } from "../code/refs.js";
import { requestApproval } from "../approvals/core.js";
import { parsePlan, planToYaml, loadPlan } from "../runner/plans.js";
import { pause, rollback, stagePct } from "../runner/rollout.js";
import { code, md } from "../slack/post.js";
import type { Tool } from "./llm.js";

export interface ToolCtx {
  user: string; // slack user id or "halyard"
  channel?: string | null;
  threadTs?: string | null;
}

type Kind = "read" | "gated" | "safe_write";

interface ToolDef<S extends z.ZodType> {
  name: string;
  description: string;
  kind: Kind;
  schema: S;
  run: (args: z.infer<S>, ctx: ToolCtx) => Promise<unknown>;
}

const defs: ToolDef<z.ZodType>[] = [];
function tool<S extends z.ZodType>(d: ToolDef<S>) {
  defs.push(d as unknown as ToolDef<z.ZodType>);
}

const envArg = z.string().optional().describe(`Flagsmith environment name. Defaults to "${config.flagsmith.defaultEnvironment}".`);
const env = (e?: string) => e || config.flagsmith.defaultEnvironment;

/** The single active rollout for a flag. Environment names are normalised through Flagsmith ("prod" → "production"). */
async function resolveRollout(flag: string, environment?: string) {
  const envName = environment ? (await flagsmith.env(environment)).name : undefined;
  return rollouts.resolve(flag, envName);
}
const rolloutEnvArg = z.string().optional().describe("Environment of the rollout. Required only if the flag is rolling out in more than one.");

function featureSummary(f: Feature) {
  const s = f.environment_feature_state;
  return {
    name: f.name,
    type: f.type,
    description: f.description || undefined,
    enabled_by_default: s?.enabled ?? null,
    value: s?.feature_state_value ?? undefined,
    segment_overrides: f.num_segment_overrides ?? undefined,
    identity_overrides: f.num_identity_overrides ?? undefined,
    archived: f.is_archived || undefined,
    created: f.created_date,
    last_changed: f.last_modified_in_current_environment ?? s?.updated_at,
  };
}

// ======================= READ =======================

tool({
  name: "list_flags",
  kind: "read",
  description: "List all flags in an environment with their default state, override counts and any Halyard rollout in progress.",
  schema: z.object({ environment: envArg, search: z.string().optional() }),
  async run({ environment, search }) {
    const fs = await flagsmith.features(env(environment));
    const active = new Map(rollouts.active().map((r) => [r.flag, r]));
    return fs
      .filter((f) => !search || f.name.includes(search))
      .map((f) => {
        const r = active.get(f.name);
        return { ...featureSummary(f), rollout: r ? `${r.state} at ${stagePct(r)}% (#${r.id})` : undefined };
      });
  },
});

tool({
  name: "get_flag",
  kind: "read",
  description: "Everything about one flag: state in every environment, segment overrides (with % for rollout segments), Halyard's plan and rollout, cleanup decision and dashboard link.",
  schema: z.object({ flag: z.string() }),
  async run({ flag }) {
    const envs = await flagsmith.environments();
    const perEnv: Record<string, unknown> = {};
    let featureId: number | undefined;
    for (const e of envs) {
      const f = await flagsmith.feature(flag, e.name);
      if (!f) return { error: `Flag "${flag}" does not exist in Flagsmith` };
      featureId = f.id;
      const segs = await flagsmith.featureSegments(e.name, f.id).catch(() => []);
      const overrides = [];
      for (const s of segs) {
        const name = s.segment_name ?? String(s.segment);
        const pct = name.startsWith(ROLLOUT_SEGMENT_PREFIX) ? await flagsmith.getSplit(s.segment).catch(() => null) : undefined;
        overrides.push({ segment: name, priority: s.priority, ...(pct !== undefined ? { rollout_percent: pct } : {}) });
      }
      perEnv[e.name] = { ...featureSummary(f), segment_overrides: overrides };
    }
    const r = rollouts.latestFor(flag);
    return {
      flag,
      feature_id: featureId,
      environments: perEnv,
      plan: loadPlan(flag),
      rollout: r ? { id: r.id, state: r.state, environment: r.environment, current_percent: stagePct(r), stages: r.plan.stages, started: new Date(r.created_at).toISOString() } : null,
      cleanup_decision: decisions.get(flag) ?? null,
      dashboard: await flagsmith.dashboardLink(flag),
    };
  },
});

tool({
  name: "get_identity_flags",
  kind: "read",
  description:
    "Which flags a specific user gets and WHY (reason: identity override, segment match, or environment default). Use for 'what does user X see' and 'why doesn't user X see Y'. Pass traits if the user mentions them.",
  schema: z.object({
    identifier: z.string().describe("The user's identifier as used in the app, e.g. user id or email"),
    environment: envArg,
    flag: z.string().optional().describe("Only return this flag"),
    traits: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  }),
  async run({ identifier, environment, flag, traits }) {
    const flags = await flagsmith.identityFlags(env(environment), identifier, traits);
    const rows = flags
      .filter((f) => !flag || f.feature.name === flag)
      .map((f) => ({ flag: f.feature.name, enabled: f.enabled, value: f.feature_state_value, variant: f.variant ?? undefined, reason: f.reason ?? "unknown" }));
    return {
      identifier,
      environment: env(environment),
      flags: rows,
      how_to_read_reason:
        "IDENTITY_OVERRIDE = set for this user directly; TARGETING_MATCH;segment=X = matched segment X (halyard_rollout_* segments are % rollouts); SPLIT = multivariate % allocation; DEFAULT = environment default.",
      dashboard: await flagsmith.dashboardLink(flag, environment),
    };
  },
});

tool({
  name: "compare_environments",
  kind: "read",
  description: "Flags whose state differs between two environments (e.g. on in production but off in staging).",
  schema: z.object({ a: z.string(), b: z.string() }),
  async run({ a, b }) {
    const [fa, fb] = await Promise.all([flagsmith.features(a), flagsmith.features(b)]);
    const mb = new Map(fb.map((f) => [f.name, f]));
    return fa
      .map((f) => ({ flag: f.name, [a]: f.environment_feature_state?.enabled ?? null, [b]: mb.get(f.name)?.environment_feature_state?.enabled ?? null }))
      .filter((r) => r[a] !== r[b]);
  },
});

tool({
  name: "get_audit_log",
  kind: "read",
  description: "Recent changes in Flagsmith (who changed what, when). Filter by flag name.",
  schema: z.object({ flag: z.string().optional(), environment: z.string().optional(), since_hours: z.number().optional() }),
  async run({ flag, environment, since_hours }) {
    const sinceIso = since_hours ? new Date(Date.now() - since_hours * 3600e3).toISOString() : undefined;
    return flagsmith.auditLog({ search: flag, environment, sinceIso, limit: 50 });
  },
});

tool({
  name: "get_experiment_results",
  kind: "read",
  description:
    "Flagsmith experiment results for a multivariate flag, including win probability. Statistical significance is Flagsmith's call, not yours: quote its numbers.",
  schema: z.object({ flag: z.string().optional(), environment: envArg }),
  async run({ flag, environment }) {
    const list = await flagsmith.experiments(env(environment));
    let wanted = list;
    if (flag) {
      const f = await flagsmith.feature(flag, env(environment));
      wanted = list.filter((x) => x.feature === f?.id);
    }
    const out = [];
    for (const x of wanted.slice(0, 5)) out.push({ ...x, results: await flagsmith.experimentResults(env(environment), x.id).catch((e) => ({ error: String(e) })) });
    return out.length ? out : { message: "No experiments found" };
  },
});

tool({
  name: "get_metrics",
  kind: "read",
  description: "Traffic, error rate and success metric for users who have the flag on vs off, from the app's event stream.",
  schema: z.object({ flag: z.string(), environment: envArg, window_min: z.number().optional(), success_metric: z.string().optional() }),
  async run({ flag, environment, window_min, success_metric }) {
    const envName = (await flagsmith.env(env(environment))).name;
    return events.metrics(flag, { environment: envName, windowMin: window_min, successMetric: success_metric ?? loadPlan(flag)?.success_metric });
  },
});

tool({
  name: "find_code_references",
  kind: "read",
  description: "Where a flag is used in the code (file, line, snippet).",
  schema: z.object({ flag: z.string() }),
  async run({ flag }) {
    const refs = await findReferences(flag);
    return refs.length ? refs : { message: `No references to "${flag}" in ${config.codeDirs.join(", ")}` };
  },
});

tool({
  name: "get_rollout_state",
  kind: "read",
  description: "Halyard rollouts: all active ones, or the latest one for a flag including its history.",
  schema: z.object({ flag: z.string().optional() }),
  async run({ flag }) {
    if (!flag) {
      return rollouts.active().map((r) => ({ id: r.id, flag: r.flag, environment: r.environment, state: r.state, percent: stagePct(r), stages: r.plan.stages }));
    }
    const r = rollouts.latestFor(flag);
    if (!r) return { message: `No Halyard rollout for ${flag}` };
    return { ...r, percent: stagePct(r), history: rollouts.events(r.id), pending_approvals: approvals.pending().filter((a) => a.payload.rolloutId === r.id).map((a) => a.summary) };
  },
});

tool({
  name: "get_decisions",
  kind: "read",
  description: "Cleanup decisions people made (approved, declined = keep forever, snoozed).",
  schema: z.object({ flag: z.string().optional() }),
  async run({ flag }) {
    return flag ? (decisions.get(flag) ?? { message: "No decision recorded" }) : decisions.all();
  },
});

tool({
  name: "get_activity",
  kind: "read",
  description: "What Halyard did recently: every action with who approved it.",
  schema: z.object({ since_hours: z.number().default(24) }),
  async run({ since_hours }) {
    return activity.since(Date.now() - since_hours * 3600e3, 60).map((a) => ({ ...a, at: new Date(a.at as number).toISOString() }));
  },
});

// ======================= GATED (approval card only) =======================

tool({
  name: "propose_rollout_plan",
  kind: "gated",
  description:
    "Post a drafted rollout plan for approval. Nothing changes until a person clicks Approve. Plan fields: flag, environment, owner, strategy (gradual|canary|experiment), stages (ascending %, ending at 100), min_time_per_stage (e.g. 30m), auto_advance (default false), rollback_if.error_rate_above (percent), success_metric, stale_after_full_rollout (e.g. 14d).",
  schema: z.object({ plan: z.record(z.string(), z.unknown()), rationale: z.string().describe("One or two sentences on why this plan fits the flag") }),
  async run({ plan, rationale }, ctx) {
    const p = parsePlan(plan);
    const a = await requestApproval({
      kind: "start_rollout",
      payload: { flag: p.flag, plan: p },
      summary: `Roll out *${p.flag}* in _${p.environment}_: ${p.stages.join("% → ")}%. ${rationale}`,
      details: [md(code(planToYaml(p)))],
      requestedBy: ctx.user === "halyard" ? "halyard" : `<@${ctx.user}>`,
      threadTs: ctx.threadTs,
      channel: ctx.channel,
      editable: true,
      rejectLabel: "Cancel",
    });
    return { posted_approval: a.id, note: "Approval card posted. Tell the user briefly; do not repeat the plan." };
  },
});

tool({
  name: "propose_action",
  kind: "gated",
  description:
    "Ask for approval before a change that adds risk. kinds: advance_stage (move a running rollout to its next stage), open_cleanup_pr (remove a flag from code, keeping the 'on' or 'off' path), archive_flag (archive in Flagsmith after its code is gone). Nothing happens until a person approves.",
  schema: z.object({
    kind: z.enum(["advance_stage", "open_cleanup_pr", "archive_flag"]),
    flag: z.string(),
    keep: z.enum(["on", "off"]).optional().describe("open_cleanup_pr: which code path to keep"),
    environment: rolloutEnvArg,
    reason: z.string(),
  }),
  async run({ kind, flag, keep, environment, reason }, ctx) {
    const requestedBy = ctx.user === "halyard" ? "halyard" : `<@${ctx.user}>`;
    if (kind === "advance_stage") {
      const r = await resolveRollout(flag, environment);
      const next = r.plan.stages[r.stage_index + 1];
      if (next === undefined) return { error: "Already at the last stage" };
      const a = await requestApproval({
        kind,
        payload: { rolloutId: r.id, flag, toPct: next, fromStage: r.stage_index },
        summary: `Move *${flag}* from ${stagePct(r)}% to *${next}%*. ${reason}`,
        requestedBy,
        threadTs: ctx.threadTs ?? r.slack_ts,
        channel: ctx.channel ?? r.slack_channel,
        approveLabel: `Next stage (${next}%)`,
        rejectLabel: "Hold",
      });
      return { posted_approval: a.id };
    }
    if (kind === "open_cleanup_pr") {
      const k = keep ?? "on";
      const a = await requestApproval({
        kind,
        payload: { flag, keep: k },
        summary: `Open a PR removing *${flag}* from the code, keeping the *${k}* path. ${reason}`,
        requestedBy,
        threadTs: ctx.threadTs,
        channel: ctx.channel,
      });
      return { posted_approval: a.id };
    }
    const a = await requestApproval({ kind, payload: { flag }, summary: `Archive *${flag}* in Flagsmith. ${reason}`, requestedBy, threadTs: ctx.threadTs, channel: ctx.channel });
    return { posted_approval: a.id };
  },
});

// ======================= SAFE WRITES (allowed alone: they reduce risk) =======================

tool({
  name: "rollback_flag",
  kind: "safe_write",
  description: "Immediately roll a Halyard-managed rollout back to 0%. Allowed without approval because it reduces risk. Only use when the user asks or there is clear evidence of harm.",
  schema: z.object({ flag: z.string(), environment: rolloutEnvArg, reason: z.string() }),
  async run({ flag, environment, reason }, ctx) {
    const r = await resolveRollout(flag, environment);
    return { result: await rollback(r.id, ctx.user, reason) };
  },
});

tool({
  name: "pause_rollout",
  kind: "safe_write",
  description: "Hold a rollout at its current percentage (no further stages until resumed).",
  schema: z.object({ flag: z.string(), environment: rolloutEnvArg, reason: z.string() }),
  async run({ flag, environment, reason }, ctx) {
    const r = await resolveRollout(flag, environment);
    return { result: await pause(r.id, ctx.user, reason) };
  },
});

tool({
  name: "remember_decision",
  kind: "safe_write",
  description: "Record a cleanup decision for a flag: declined (keep it, never suggest again), snoozed (suggest again after N days) or clear (forget the decision, e.g. /halyard revisit).",
  schema: z.object({ flag: z.string(), decision: z.enum(["declined", "snoozed", "clear"]), days: z.number().optional(), reason: z.string().optional() }),
  async run({ flag, decision, days, reason }, ctx) {
    if (decision === "clear") decisions.clear(flag);
    else decisions.set(flag, decision, ctx.user, { until: decision === "snoozed" ? Date.now() + (days ?? 14) * 86400e3 : undefined, reason });
    activity.log({ actor: ctx.user, action: "decision", target: flag, summary: `${flag}: ${decision}${reason ? ` (${reason})` : ""}` });
    return { ok: true };
  },
});

// ======================= export =======================

export const TOOLS = defs;

export function openAiTools(filter?: (d: ToolDef<z.ZodType>) => boolean): Tool[] {
  return defs
    .filter((d) => !filter || filter(d))
    .map((d) => {
      const schema = z.toJSONSchema(d.schema, { io: "input" }) as Record<string, unknown>;
      delete schema.$schema;
      return { type: "function" as const, function: { name: d.name, description: `[${d.kind}] ${d.description}`, parameters: schema } };
    });
}

export async function runTool(name: string, rawArgs: string, ctx: ToolCtx): Promise<unknown> {
  const d = defs.find((x) => x.name === name);
  if (!d) return { error: `Unknown tool ${name}` };
  let args: unknown;
  try {
    args = d.schema.parse(rawArgs ? JSON.parse(rawArgs) : {});
  } catch (e) {
    return { error: `Invalid arguments for ${name}: ${(e as Error).message}` };
  }
  try {
    return await d.run(args, ctx);
  } catch (e) {
    return { error: (e as Error).message };
  }
}

