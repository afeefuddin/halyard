// Generic access to the Flagsmith MCP server for the agent.
//
// Reads: only tools on a hand-vetted allowlist (that the server also marks read-only) run directly.
// Writes: only tools listed in POLICIES can be proposed. Each one has a strict argument schema (unknown fields
// and loosely typed values are rejected) and a resolver that works out, from live Flagsmith data, exactly which
// project, environment, flag and segment the call touches, refusing anything it can't resolve. The parsed,
// checked arguments are what gets sent. The same check runs again under the flag lock when a person approves,
// and the call runs once. Everything else (raw versions, change requests, release pipelines, experiments, project
// settings, invites…) is refused with a pointer to the dashboard. One translation: in a versioned (v2)
// environment, a segment override or an environment-default change is published as a new version holding only
// that change, the same way rollouts attach their own segment.
import { z } from "zod";
import { config } from "../config.js";
import { activity, rollouts } from "../store/repo.js";
import { registerExecutor } from "../approvals/core.js";
import { slackName } from "../slack/post.js";
import { withFlagLock } from "../runner/lock.js";
import { mcp } from "./mcp.js";
import { flagsmith, ROLLOUT_SEGMENT_PREFIX, type Environment, type Feature, type Segment } from "./client.js";

/** Read tools vetted by hand (GET endpoints). A tool the server adds or relabels later is NOT read until listed here. */
export const READ_ALLOWLIST = new Set([
  "get_environment_feature_versions",
  "get_environment_feature_version_states",
  "get_experiment",
  "get_experiment_exposures",
  "get_experiment_results",
  "get_feature_code_references",
  "get_feature_evaluation_data",
  "get_feature_external_resources",
  "get_feature_flag",
  "get_feature_health_events",
  "get_feature_lifecycle_counts",
  "get_metric",
  "get_project",
  "get_project_segment",
  "get_release_pipeline",
  "list_environment_change_requests",
  "list_environments",
  "list_experiments",
  "list_feature_multivariate_options",
  "list_feature_segments",
  "list_metrics",
  "list_organization_groups",
  "list_organization_invites",
  "list_organization_roles",
  "list_organizations",
  "list_project_change_requests",
  "list_project_environments",
  "list_project_features",
  "list_project_release_pipelines",
  "list_project_segments",
  "list_projects_in_organization",
]);

type Args = Record<string, unknown>;
export interface Target {
  /** What the call touches, in words a person can check on the card. */
  scope: string;
  /** Flag the call can change exposure of: approved writes take this flag's lock. */
  flag?: string;
}
class Refused extends Error {}
const refuse = (m: string): never => {
  throw new Refused(m);
};
/** Names from Flagsmith go into Slack mrkdwn: shown verbatim in a code span, so they can't format or mislead the headline. */
const clean = slackName;

// ---------- strict argument schemas ----------
const id = z.number().int().positive();
const name = z
  .string()
  .min(1)
  .max(150)
  .regex(/^[A-Za-z0-9_.\-]+( [A-Za-z0-9_.\-]+)*$/, "letters, digits, _ . - and single inner spaces only");
/** Flagsmith trims and compares names loosely: treat anything that normalises to the Halyard prefix as reserved. */
const reserved = (n: string) => n.trim().toLowerCase().startsWith(ROLLOUT_SEGMENT_PREFIX);
const text = z.string().max(500);
const condition = z.strictObject({
  operator: z.string().regex(/^[A-Z_]+$/),
  // "$.segments…" / "$.flags…" read other segments' or flags' results: their effect can't be checked here.
  property: z.string().max(200).refine((p) => !p.trim().startsWith("$"), "context ($.…) properties aren't allowed").nullable().optional(),
  value: z.string().max(1000).nullable().optional(),
  description: text.nullable().optional(),
});
interface RuleIn {
  type: "ALL" | "ANY" | "NONE";
  rules?: RuleIn[];
  conditions?: z.infer<typeof condition>[];
}
const rule: z.ZodType<RuleIn> = z.lazy(() =>
  z.strictObject({ type: z.enum(["ALL", "ANY", "NONE"]), rules: z.array(rule).max(20).optional(), conditions: z.array(condition).max(50).optional() }),
);
// FastMCP drops top-level null arguments, so a null on the card wouldn't be sent: top-level values can't be null.
const stateValue = z.union([z.string().max(1000), z.number(), z.boolean()]);
const envKey = z.string().min(1).max(100);
const projectPkString = z.string().regex(/^\d+$/);
const mvValue = {
  type: z.enum(["unicode", "int", "bool"]).optional(),
  string_value: z.string().max(1000).optional(),
  integer_value: z.number().int().optional(),
  boolean_value: z.boolean().optional(),
  default_percentage_allocation: z.number().min(0).max(100).optional(),
  key: z.string().max(100).optional(),
};

// ---------- resolvers (all fail closed) ----------
function ourProject(v: number, field: string) {
  if (v !== config.flagsmith.projectId) refuse(`Halyard only changes project ${config.flagsmith.projectId} (${field}=${v}).`);
}
async function envByKey(key: string): Promise<Environment> {
  return (await flagsmith.environments()).find((x) => x.api_key === key) ?? refuse(`That environment key isn't in project ${config.flagsmith.projectId}.`);
}
async function featureById(fid: number): Promise<Feature> {
  return (await flagsmith.features(undefined, { includeArchived: true, fresh: true })).find((x) => x.id === fid) ?? refuse(`Flag ${fid} isn't in project ${config.flagsmith.projectId}.`);
}
function liveRollouts() {
  return [...rollouts.active(), ...rollouts.starting()];
}
/** A flag with a live Halyard rollout (in `env`, or anywhere) is changed only through the rollout tools. */
function notManaged(f: Feature, env?: Environment) {
  const live = liveRollouts().filter((r) => r.flag.toLowerCase() === f.name.toLowerCase() && (!env || r.environment.toLowerCase() === env.name.toLowerCase()));
  if (live.length)
    refuse(`${clean(f.name)} has a live Halyard rollout in ${live.map((r) => r.environment).join(", ")}. Use the rollout controls (pause, rollback, next stage) so a rollback can't be undone by another change.`);
}
/** Look the segment up directly in this project (no capped list scan) and refuse Halyard's own. */
async function plainSegment(sid: number): Promise<Segment> {
  if (rollouts.segmentIds().includes(sid)) refuse("That's a Halyard rollout segment. Use the rollout controls instead.");
  let seg: Segment | undefined;
  try {
    seg = await flagsmith.segment(sid, { attempts: 1 });
  } catch {
    refuse(`Segment ${sid} isn't in project ${config.flagsmith.projectId}.`);
  }
  if (!seg || seg.id !== sid) refuse(`Segment ${sid} isn't in project ${config.flagsmith.projectId}.`);
  if (seg!.name.startsWith(ROLLOUT_SEGMENT_PREFIX)) refuse("That's a Halyard rollout segment. Use the rollout controls instead.");
  return seg!;
}

/** In a versioned environment: refuse if a version is scheduled to go live later (it would replace this change). */
async function noScheduledVersion(env: Environment, f: Feature) {
  const versions = await mcp.call<{ results?: { published?: boolean; is_live?: boolean; live_from?: string | null }[]; next?: string | null }>(
    "get_environment_feature_versions",
    { path: { environment_pk: env.id, feature_pk: f.id }, query: { page_size: 100 } },
  );
  if (!versions || !Array.isArray(versions.results) || versions.next) refuse(`Couldn't read the versions of ${clean(f.name)}, so this won't run.`);
  if (versions.results!.some((v) => v.published && !v.is_live && v.live_from && Date.parse(v.live_from) > Date.now()))
    refuse(`${clean(f.name)} has a version scheduled to go live later in ${clean(env.name)}; it would replace this change. Do it in the Flagsmith dashboard.`);
}

/** Flagsmith's typed value object for a plain value (a version update must always carry the value). */
function typedValue(v: unknown) {
  if (typeof v === "boolean") return { type: "bool", boolean_value: v };
  if (typeof v === "number" && Number.isInteger(v)) return { type: "int", integer_value: v };
  return { type: "unicode", string_value: v === null || v === undefined ? null : String(v) };
}

/** In a versioned environment: refuse if this segment already overrides the flag, or a later version is scheduled. */
async function versionedOverrideIsSafe(env: Environment, f: Feature, seg: Segment) {
  const overrides = await mcp.call<{ results?: { segment: number }[]; next?: string | null }>("list_feature_segments", {
    query: { environment: env.id, feature: f.id, page_size: 100 },
  });
  if (!overrides || !Array.isArray(overrides.results) || overrides.next) refuse(`Couldn't read all overrides of ${clean(f.name)}, so this won't run.`);
  if (overrides.results!.some((o) => o.segment === seg.id))
    refuse(`${clean(f.name)} already has an override for ${clean(seg.name)} in ${clean(env.name)}. Change or remove it in the Flagsmith dashboard.`);
  await noScheduledVersion(env, f);
}

/** The environment default a feature-state id belongs to; anything else is refused. */
async function environmentDefault(env: Environment, stateId: number, feature: number): Promise<Feature> {
  const owner = (await flagsmith.features(env.name, { includeArchived: true, fresh: true })).find((f) => f.environment_feature_state?.id === stateId);
  if (!owner) refuse(`Feature state ${stateId} isn't an environment default in ${clean(env.name)}.`);
  if (owner!.id !== feature) refuse("feature doesn't match the feature state.");
  return owner!;
}

interface Policy {
  schema: z.ZodType;
  check: (a: never) => Promise<Target>;
  /** How an approved call runs, when it isn't the tool itself with the checked arguments. */
  run?: (a: never) => Promise<unknown>;
}
const policy = <S extends z.ZodType>(schema: S, check: (a: z.infer<S>) => Promise<Target>, run?: (a: z.infer<S>) => Promise<unknown>): Policy => ({
  schema,
  check: check as Policy["check"],
  run: run as Policy["run"],
});

/** Tools the agent may never use, with the reason it gives. */
export const BLOCKED: Record<string, string> = {
  create_organization_invite: "Inviting people is organisation-wide.",
  update_project: "Project-wide settings (SDK visibility, Edge migration, approvals…) are out of scope.",
  delete_feature_segment: "It takes only an override id, which can't be checked safely.",
  update_feature_state: "It takes only a feature-state id. Use update_environment_feature_state.",
  create_environment_feature_version:
    "Raw feature versions replace the live snapshot, which can't be fully checked from Slack. In versioned environments use create_segment_override (segment override) or update_environment_feature_state (default on/off or value): Halyard publishes them as a version itself.",
  create_environment_feature_version_state: "Feature versions can't be fully checked from Slack.",
  update_environment_feature_version_state: "Feature versions can't be fully checked from Slack.",
  publish_environment_feature_version: "Publishing a version replaces the live snapshot, which can't be fully checked from Slack.",
  create_environment_feature_change_request: "Change requests carry nested overrides that can't be fully checked from Slack.",
  add_feature_to_release_pipeline: "Release pipelines change exposure over time.",
  create_experiment: "Experiments change who sees which variant.",
  update_experiment: "Experiments change who sees which variant.",
  update_feature: "A flag PUT replaces fields the card wouldn't show (metadata, and Flagsmith ignores renames).",
  update_project_segment: "A segment PUT replaces its metadata, and the new rules can reach flags mid-rollout through scheduled versions.",
  create_metric: "The MCP schema drops the metric definition, so the call can't do what the card says.",
  update_metric: "The MCP schema drops the metric definition, so the call can't do what the card says.",
};

export const POLICIES: Record<string, Policy> = {
  create_feature: policy(z.strictObject({ project_pk: id, name, description: text.optional() }), async (a) => {
    ourProject(a.project_pk, "project_pk");
    return { scope: `new flag ${clean(a.name)} (off everywhere)` };
  }),
  create_feature_multivariate_option: policy(z.strictObject({ project_pk: projectPkString, feature_pk: id, feature: id, ...mvValue }), async (a) => {
    ourProject(Number(a.project_pk), "project_pk");
    if (a.feature !== a.feature_pk) refuse("feature and feature_pk disagree.");
    const f = await featureById(a.feature_pk);
    notManaged(f);
    return { scope: `variants of ${clean(f.name)} (all environments)`, flag: f.name };
  }),
  update_feature_multivariate_option: policy(
    z.strictObject({ project_pk: projectPkString, feature_pk: id, feature: id, id__path: id, ...mvValue }),
    async (a) => {
      ourProject(Number(a.project_pk), "project_pk");
      if (a.feature !== a.feature_pk) refuse("feature and feature_pk disagree.");
      const f = await featureById(a.feature_pk);
      notManaged(f);
      if (!(f.multivariate_options ?? []).some((o) => o.id === a.id__path)) refuse(`Variant ${a.id__path} isn't on ${clean(f.name)}.`);
      return { scope: `variant ${a.id__path} of ${clean(f.name)} (all environments)`, flag: f.name };
    },
  ),
  delete_feature_multivariate_option: policy(z.strictObject({ project_pk: projectPkString, feature_pk: id, id }), async (a) => {
    ourProject(Number(a.project_pk), "project_pk");
    const f = await featureById(a.feature_pk);
    notManaged(f);
    if (!(f.multivariate_options ?? []).some((o) => o.id === a.id)) refuse(`Variant ${a.id} isn't on ${clean(f.name)}.`);
    return { scope: `delete variant ${a.id} of ${clean(f.name)} (all environments)`, flag: f.name };
  }),
  create_project_segment: policy(
    z.strictObject({ project_pk: id, name, description: text.optional(), rules: z.array(rule).min(1).max(20) }),
    async (a) => {
      ourProject(a.project_pk, "project_pk");
        if (reserved(a.name)) refuse(`Names starting with ${ROLLOUT_SEGMENT_PREFIX} are reserved for Halyard.`);
      return { scope: `new segment ${clean(a.name)}` };
    },
  ),
  create_segment_override: policy(
    z.strictObject({
      environment_api_key: envKey,
      feature_pk: id,
      feature: id.optional(),
      enabled: z.boolean(),
      feature_state_value: z.strictObject({
        type: z.enum(["unicode", "int", "bool"]),
        string_value: z.string().max(1000).nullable().optional(),
        integer_value: z.number().int().nullable().optional(),
        boolean_value: z.boolean().nullable().optional(),
      }),
      feature_segment: z.strictObject({ segment: id, priority: z.number().int().min(0).optional() }),
    }),
    async (a) => {
      if (a.feature !== undefined && a.feature !== a.feature_pk) refuse("feature and feature_pk disagree.");
      const env = await envByKey(a.environment_api_key);
      const f = await featureById(a.feature_pk);
      notManaged(f, env);
      const seg = await plainSegment(a.feature_segment.segment);
      if (env.use_v2_feature_versioning) await versionedOverrideIsSafe(env, f, seg);
      const how = env.use_v2_feature_versioning ? ", published as a new version" : "";
      return { scope: `flag ${clean(f.name)} for segment ${clean(seg.name)} in ${clean(env.name)} (${a.enabled ? "ON" : "OFF"}${how})`, flag: f.name };
    },
    async (a) => {
      const env = await envByKey(a.environment_api_key);
      if (!env.use_v2_feature_versioning) return mcp.callFlat("create_segment_override", a, { attempts: 1 });
      // v2: direct override writes are rejected; a new version that only adds this override is the equivalent.
      return mcp.call(
        "create_environment_feature_version",
        {
          path: { environment_pk: env.id, feature_pk: a.feature_pk },
          body: {
            feature_states_to_create: [{ enabled: a.enabled, feature_state_value: a.feature_state_value, feature_segment: a.feature_segment }],
            publish_immediately: true,
          },
        },
        { attempts: 1 },
      );
    },
  ),
  update_environment_feature_state: policy(
    z.strictObject({ environment_api_key: envKey, id__path: id, feature: id, enabled: z.boolean(), feature_state_value: stateValue.optional() }),
    async (a) => {
      const env = await envByKey(a.environment_api_key);
      // Resolve the state id to its flag ourselves: it must be this flag's environment default in this environment.
      const owner = await environmentDefault(env, a.id__path, a.feature);
      notManaged(owner, env);
      if (env.use_v2_feature_versioning) await noScheduledVersion(env, owner);
      const value = a.feature_state_value === undefined ? "" : `, value ${JSON.stringify(a.feature_state_value)}`;
      const how = env.use_v2_feature_versioning ? ", published as a new version" : "";
      return { scope: `flag ${clean(owner.name)} for everyone in ${clean(env.name)} (${a.enabled ? "ON" : "OFF"}${value}${how})`, flag: owner.name };
    },
    async (a) => {
      const env = await envByKey(a.environment_api_key);
      if (!env.use_v2_feature_versioning) return mcp.callFlat("update_environment_feature_state", a, { attempts: 1 });
      // v2: a new version that only updates the environment default. A version update must carry the value,
      // so an on/off-only change resends the current value unchanged.
      const owner = await environmentDefault(env, a.id__path, a.feature);
      const value = a.feature_state_value !== undefined ? a.feature_state_value : owner.environment_feature_state?.feature_state_value;
      return mcp.call(
        "create_environment_feature_version",
        {
          path: { environment_pk: env.id, feature_pk: a.feature },
          body: {
            feature_states_to_update: [{ feature_segment: null, enabled: a.enabled, feature_state_value: typedValue(value) }],
            publish_immediately: true,
          },
        },
        { attempts: 1 },
      );
    },
  ),
};

/** Longest pretty-printed payload shown on a card (Slack sections hold ~3000 chars; the rest of the block is <100). */
export const MAX_REVIEWABLE_ARGS = 2400;

export type WriteCheck = { ok: true; target: Target; args: Args } | { ok: false; reason: string };

/** Validate and resolve a write. On success `args` is the canonical payload to show and send. */
export async function checkWrite(tool: string, rawArgs: Args): Promise<WriteCheck> {
  try {
    await mcp.connect();
    if (!mcp.info(tool)) return { ok: false, reason: `Flagsmith has no tool "${tool}".` };
    if (READ_ALLOWLIST.has(tool)) return { ok: false, reason: `"${tool}" only reads: use flagsmith_read.` };
    if (BLOCKED[tool]) return { ok: false, reason: `${BLOCKED[tool]} Do this in the Flagsmith dashboard.` };
    const p = POLICIES[tool];
    if (!p) return { ok: false, reason: `Halyard has no safety policy for "${tool}", so it won't run it. Use the Flagsmith dashboard.` };
    const parsed = p.schema.safeParse(rawArgs);
    if (!parsed.success)
      return { ok: false, reason: `Arguments rejected: ${parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`).join("; ").slice(0, 400)}` };
    const args = parsed.data as Args;
    const shown = JSON.stringify(args, null, 2);
    if (shown.length > MAX_REVIEWABLE_ARGS || shown.includes("`")) return { ok: false, reason: "That call can't be shown exactly on a Slack card (too long, or contains backticks)." };
    return { ok: true, target: await p.check(args as never), args };
  } catch (e) {
    if (e instanceof Refused) return { ok: false, reason: e.message };
    return { ok: false, reason: `Couldn't check that change against Flagsmith (${(e as Error).message}), so it won't run.` };
  }
}

/** The card headline, built only from the checked target. */
export function describeWrite(tool: string, target: Target, destructive: boolean): string {
  return `${destructive ? ":warning: *Destructive.* " : ""}Run \`${tool}\` on ${target.scope}.`;
}

export async function readCall(tool: string, args: Args) {
  await mcp.connect();
  const info = mcp.info(tool);
  if (!info) return { error: `Flagsmith has no tool "${tool}". Call flagsmith_describe with no tool to list them.` };
  if (!READ_ALLOWLIST.has(tool) || !info.readOnly) return { error: `"${tool}" isn't a vetted read tool. To change something, propose it with flagsmith_write.` };
  return mcp.callFlat(tool, args, { attempts: 1 });
}

/** Re-check and run an approved call. Holds the flag's lock so rollout start can't interleave. */
async function runApproved(tool: string, args: Args, approvedBy: string): Promise<string> {
  const first = await checkWrite(tool, args);
  if (!first.ok) throw new Error(first.reason);
  const go = async () => {
    const check = await checkWrite(tool, args); // final check inside the lock
    if (!check.ok) throw new Error(check.reason);
    const custom = POLICIES[tool]?.run;
    const res = custom ? await custom(check.args as never) : await mcp.callFlat(tool, check.args, { attempts: 1 });
    flagsmith.invalidate();
    activity.log({ actor: approvedBy, action: "flagsmith_call", target: tool, summary: `${tool} on ${check.target.scope}: ${JSON.stringify(check.args).slice(0, 300)}` });
    const createdId = res && typeof res === "object" && "id" in res ? ` (id ${String((res as { id: unknown }).id)})` : "";
    return `Ran ${tool} on ${check.target.scope}.${createdId}`;
  };
  return first.target.flag ? withFlagLock(first.target.flag, go) : go();
}

export function registerFlagsmithCallExecutor() {
  registerExecutor("flagsmith_call", async (payload, { approvedBy }) => runApproved(String(payload.tool), (payload.args ?? {}) as Args, approvedBy));
}
