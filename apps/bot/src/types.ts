import { z } from "zod";

const duration = z.string().regex(/^\d+\s*(s|m|h|d)$/, "use a duration like 30m, 2h or 14d");
const percent = z.union([z.number(), z.string()]).transform((v, ctx) => {
  const n = typeof v === "number" ? v : Number(String(v).replace("%", "").trim());
  if (Number.isNaN(n) || n < 0 || n > 100) {
    ctx.addIssue({ code: "custom", message: "must be a percentage between 0 and 100" });
    return z.NEVER;
  }
  return n;
});

export const RolloutPlanSchema = z.object({
  flag: z.string().min(1),
  environment: z.string().min(1),
  owner: z.string().optional(),
  strategy: z.enum(["gradual", "canary", "experiment"]).default("gradual"),
  stages: z.array(z.number().min(0).max(100)).min(1),
  min_time_per_stage: duration.default("30m"),
  auto_advance: z.boolean().default(false),
  rollback_if: z.object({ error_rate_above: percent }).default({ error_rate_above: 2 }),
  success_metric: z.string().optional(),
  stale_after_full_rollout: duration.default("14d"),
});
export type RolloutPlan = z.infer<typeof RolloutPlanSchema>;

export function parseDuration(d: string): number {
  const m = /^(\d+)\s*(s|m|h|d)$/.exec(d.trim());
  if (!m) throw new Error(`bad duration: ${d}`);
  const n = Number(m[1]);
  const unit = { s: 1e3, m: 60e3, h: 3600e3, d: 86400e3 }[m[2] as "s" | "m" | "h" | "d"];
  return n * unit;
}

export type RolloutState =
  | "starting" // Flagsmith writes in progress; nothing is live until this becomes "running"
  | "failed" // start failed and was undone
  | "running"
  | "waiting"
  | "paused"
  | "completed"
  | "rolled_back"
  | "cancelled";

export interface Rollout {
  id: number;
  flag: string;
  environment: string;
  plan: RolloutPlan;
  state: RolloutState;
  stage_index: number;
  stage_started_at: number | null;
  segment_id: number | null;
  feature_id: number | null;
  /** JSON {actor, reason, at} while a requested rollback hasn't landed in Flagsmith yet. */
  rollback_pending: string | null;
  owner: string | null;
  created_by: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  created_at: number;
  updated_at: number;
}

export const APPROVAL_KINDS = [
  "start_rollout",
  "advance_stage",
  "open_cleanup_pr",
  "archive_flag",
  "unarchive_flag",
  "adopt_change",
  "flagsmith_call",
] as const;
export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export interface Approval {
  id: number;
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  summary: string;
  status: "pending" | "approved" | "rejected" | "cancelled" | "failed" | "done";
  requested_by: string;
  decided_by: string | null;
  decided_at: number | null;
  result: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  thread_ts: string | null;
  reminders: number;
  last_reminded_at: number | null;
  created_at: number;
}

export interface Metrics {
  flag: string;
  windowMin: number;
  requests: number;
  errors: number;
  errorRate: number; // percent
  users: number;
  successEvents: number;
  successRate: number | null; // successes per user, percent
  controlErrorRate: number | null;
  controlRequests: number;
}
