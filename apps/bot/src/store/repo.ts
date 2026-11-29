import { getDb, now } from "./db.js";
import type { Approval, ApprovalKind, Metrics, Rollout, RolloutPlan, RolloutState } from "../types.js";
import { config } from "../config.js";

type Row = Record<string, unknown>;

// ---------- rollouts ----------
function toRollout(r: Row): Rollout {
  return { ...(r as unknown as Rollout), plan: JSON.parse(r.plan_json as string) as RolloutPlan };
}

const LIVE = "('starting','running','waiting','paused')";
const ACTIVE = "('running','waiting','paused')";

export const rollouts = {
  /**
   * Record a rollout before touching Flagsmith, in state "starting".
   * A partial unique index allows only one live rollout per flag+environment, so two
   * concurrent approvals can't both start one.
   */
  createStarting(input: { plan: RolloutPlan; createdBy: string }): Rollout {
    const t = now();
    try {
      const res = getDb()
        .prepare(
          `INSERT INTO rollouts(flag, environment, plan_json, state, stage_index, owner, created_by, created_at, updated_at)
           VALUES(?, ?, ?, 'starting', 0, ?, ?, ?, ?)`,
        )
        .run(input.plan.flag, input.plan.environment, JSON.stringify(input.plan), input.plan.owner ?? null, input.createdBy, t, t);
      return this.get(Number(res.lastInsertRowid))!;
    } catch (e) {
      if (/UNIQUE/i.test(String((e as Error).message))) {
        const live = this.liveFor(input.plan.flag, input.plan.environment)[0];
        throw new Error(`${input.plan.flag} already has a live rollout in ${input.plan.environment} (#${live?.id}, ${live?.state})`);
      }
      throw e;
    }
  },
  /** Every segment Halyard has ever used for a rollout (live or not): off limits for generic Flagsmith writes. */
  segmentIds(): number[] {
    return (getDb().prepare("SELECT DISTINCT segment_id AS id FROM rollouts WHERE segment_id IS NOT NULL").all() as { id: number }[]).map((r) => r.id);
  },
  get(id: number): Rollout | undefined {
    const r = getDb().prepare("SELECT * FROM rollouts WHERE id = ?").get(id) as Row | undefined;
    return r ? toRollout(r) : undefined;
  },
  /** Rollouts the runner manages (excludes "starting"). */
  active(): Rollout[] {
    return (getDb().prepare(`SELECT * FROM rollouts WHERE state IN ${ACTIVE} ORDER BY id`).all() as Row[]).map(toRollout);
  },
  /** Active rollouts for a flag, optionally in one environment. */
  activeAll(flag: string, environment?: string): Rollout[] {
    const rows = (
      environment
        ? getDb().prepare(`SELECT * FROM rollouts WHERE flag = ? COLLATE NOCASE AND environment = ? AND state IN ${ACTIVE} ORDER BY id`).all(flag, environment)
        : getDb().prepare(`SELECT * FROM rollouts WHERE flag = ? COLLATE NOCASE AND state IN ${ACTIVE} ORDER BY id`).all(flag)
    ) as Row[];
    return rows.map(toRollout);
  },
  /** Exactly one active rollout for the flag (and environment, if given), or a clear error. */
  resolve(flag: string, environment?: string): Rollout {
    const list = this.activeAll(flag, environment);
    if (!list.length) throw new Error(`${flag} has no active Halyard rollout${environment ? ` in ${environment}` : ""}`);
    if (list.length > 1) throw new Error(`${flag} is rolling out in ${list.map((r) => r.environment).join(" and ")}: say which environment`);
    return list[0];
  },
  liveFor(flag: string, environment: string): Rollout[] {
    return (getDb().prepare(`SELECT * FROM rollouts WHERE flag = ? AND environment = ? AND state IN ${LIVE}`).all(flag, environment) as Row[]).map(toRollout);
  },
  starting(): Rollout[] {
    return (getDb().prepare("SELECT * FROM rollouts WHERE state = 'starting' ORDER BY id").all() as Row[]).map(toRollout);
  },
  latestFor(flag: string): Rollout | undefined {
    const r = getDb().prepare("SELECT * FROM rollouts WHERE flag = ? ORDER BY id DESC LIMIT 1").get(flag) as Row | undefined;
    return r ? toRollout(r) : undefined;
  },
  all(limit = 50): Rollout[] {
    return (getDb().prepare("SELECT * FROM rollouts ORDER BY id DESC LIMIT ?").all(limit) as Row[]).map(toRollout);
  },
  update(
    id: number,
    fields: Partial<
      Pick<Rollout, "state" | "stage_index" | "stage_started_at" | "slack_channel" | "slack_ts" | "segment_id" | "feature_id" | "rollback_pending">
    >,
  ) {
    const keys = Object.keys(fields) as (keyof typeof fields)[];
    if (!keys.length) return;
    const sets = keys.map((k) => `${k} = ?`).join(", ");
    getDb()
      .prepare(`UPDATE rollouts SET ${sets}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => (fields[k] ?? null) as string | number | null), now(), id);
  },
  setState(id: number, state: RolloutState) {
    this.update(id, { state });
  },
  /** Record that a rollback is owed. Set before trying, so a failed attempt is retried and blocks advancing. Keeps the first request. */
  requestRollback(id: number, actor: string, reason: string) {
    getDb()
      .prepare("UPDATE rollouts SET rollback_pending = ?, updated_at = ? WHERE id = ? AND rollback_pending IS NULL")
      .run(JSON.stringify({ actor, reason, at: now() }), now(), id);
  },
  pendingRollback(r: Rollout): { actor: string; reason: string; at: number } | null {
    return r.rollback_pending ? JSON.parse(r.rollback_pending) : null;
  },
  addEvent(e: {
    rolloutId: number;
    type: string;
    fromPct?: number | null;
    toPct?: number | null;
    actor: string;
    reason?: string;
    evidence?: unknown;
  }) {
    getDb()
      .prepare("INSERT INTO rollout_events(rollout_id, type, from_pct, to_pct, actor, reason, evidence_json, at) VALUES(?,?,?,?,?,?,?,?)")
      .run(e.rolloutId, e.type, e.fromPct ?? null, e.toPct ?? null, e.actor, e.reason ?? null, e.evidence ? JSON.stringify(e.evidence) : null, now());
  },
  events(rolloutId: number) {
    return getDb().prepare("SELECT * FROM rollout_events WHERE rollout_id = ? ORDER BY id").all(rolloutId) as Row[];
  },
};

// ---------- approvals ----------
function toApproval(r: Row): Approval {
  return { ...(r as unknown as Approval), payload: JSON.parse(r.payload_json as string) };
}

export const approvals = {
  create(input: { kind: ApprovalKind; payload: Record<string, unknown>; summary: string; requestedBy: string; threadTs?: string | null }): Approval {
    const res = getDb()
      .prepare("INSERT INTO approvals(kind, payload_json, summary, requested_by, thread_ts, created_at) VALUES(?,?,?,?,?,?)")
      .run(input.kind, JSON.stringify(input.payload), input.summary, input.requestedBy, input.threadTs ?? null, now());
    return this.get(Number(res.lastInsertRowid))!;
  },
  get(id: number): Approval | undefined {
    const r = getDb().prepare("SELECT * FROM approvals WHERE id = ?").get(id) as Row | undefined;
    return r ? toApproval(r) : undefined;
  },
  pending(): Approval[] {
    return (getDb().prepare("SELECT * FROM approvals WHERE status = 'pending' ORDER BY id").all() as Row[]).map(toApproval);
  },
  /** Pending, or approved and still executing. */
  open(kind: ApprovalKind): Approval[] {
    return (getDb().prepare("SELECT * FROM approvals WHERE kind = ? AND status IN ('pending','approved') ORDER BY id").all(kind) as Row[]).map(toApproval);
  },
  pendingFor(kind: ApprovalKind, key: string, value: unknown): Approval | undefined {
    return this.pending().find((a) => a.kind === kind && a.payload[key] === value);
  },
  setMessage(id: number, channel: string, ts: string) {
    getDb().prepare("UPDATE approvals SET slack_channel = ?, slack_ts = ? WHERE id = ?").run(channel, ts, id);
  },
  setPayload(id: number, payload: Record<string, unknown>, summary?: string) {
    if (summary) getDb().prepare("UPDATE approvals SET payload_json = ?, summary = ? WHERE id = ?").run(JSON.stringify(payload), summary, id);
    else getDb().prepare("UPDATE approvals SET payload_json = ? WHERE id = ?").run(JSON.stringify(payload), id);
  },
  /** Atomically move pending -> decided. Returns false if someone else already decided. */
  decide(id: number, status: "approved" | "rejected" | "cancelled", by: string): boolean {
    const res = getDb()
      .prepare("UPDATE approvals SET status = ?, decided_by = ?, decided_at = ? WHERE id = ? AND status = 'pending'")
      .run(status, by, now(), id);
    return Number(res.changes) === 1;
  },
  finish(id: number, status: "done" | "failed", result: string) {
    getDb().prepare("UPDATE approvals SET status = ?, result = ? WHERE id = ?").run(status, result, id);
  },
  reminded(id: number) {
    getDb().prepare("UPDATE approvals SET reminders = reminders + 1, last_reminded_at = ? WHERE id = ?").run(now(), id);
  },
};

// ---------- decisions ----------
export interface Decision {
  flag: string;
  decision: "approved" | "declined" | "snoozed";
  until: number | null;
  by_user: string;
  reason: string | null;
  at: number;
}
export const decisions = {
  set(flag: string, decision: Decision["decision"], by: string, opts: { until?: number; reason?: string } = {}) {
    getDb()
      .prepare(
        `INSERT INTO decisions(flag, decision, until, by_user, reason, at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(flag) DO UPDATE SET decision = excluded.decision, until = excluded.until, by_user = excluded.by_user, reason = excluded.reason, at = excluded.at`,
      )
      .run(flag, decision, opts.until ?? null, by, opts.reason ?? null, now());
  },
  get(flag: string): Decision | undefined {
    return getDb().prepare("SELECT * FROM decisions WHERE flag = ?").get(flag) as Decision | undefined;
  },
  clear(flag: string) {
    getDb().prepare("DELETE FROM decisions WHERE flag = ?").run(flag);
  },
  all(): Decision[] {
    return getDb().prepare("SELECT * FROM decisions ORDER BY at DESC").all() as unknown as Decision[];
  },
  /** True if this flag should not be suggested for cleanup right now. */
  suppressed(flag: string): boolean {
    const d = this.get(flag);
    if (!d) return false;
    if (d.decision === "declined" || d.decision === "approved") return true;
    if (d.decision === "snoozed") return (d.until ?? 0) > now();
    return false;
  },
};

// ---------- activity log ----------
export const activity = {
  log(e: { actor: string; action: string; target?: string; summary: string; evidence?: unknown; approvalId?: number; approvedBy?: string }) {
    getDb()
      .prepare("INSERT INTO activity_log(actor, action, target, summary, evidence_json, approval_id, approved_by, at) VALUES(?,?,?,?,?,?,?,?)")
      .run(
        e.actor,
        e.action,
        e.target ?? null,
        e.summary,
        e.evidence === undefined ? null : JSON.stringify(e.evidence),
        e.approvalId ?? null,
        e.approvedBy ?? null,
        now(),
      );
  },
  since(ts: number, limit = 100) {
    return getDb().prepare("SELECT * FROM activity_log WHERE at >= ? ORDER BY id DESC LIMIT ?").all(ts, limit) as Row[];
  },
};

// ---------- traffic events / metrics ----------
export interface IncomingEvent {
  user_id: string;
  flag: string;
  /** Flagsmith environment name; defaults to FLAGSMITH_DEFAULT_ENV. */
  environment?: string;
  enabled: boolean;
  variant?: string | null;
  name?: string;
  ok?: boolean;
  at?: number;
}
export const events = {
  insert(list: IncomingEvent[]) {
    const stmt = getDb().prepare("INSERT INTO events(user_id, flag, environment, enabled, variant, name, ok, at) VALUES(?,?,?,?,?,?,?,?)");
    getDb().exec("BEGIN");
    try {
      for (const e of list) {
        stmt.run(String(e.user_id), e.flag, (e.environment || config.flagsmith.defaultEnvironment).toLowerCase(), e.enabled ? 1 : 0, e.variant ?? null, e.name ?? "request", e.ok === false ? 0 : 1, e.at ?? now());
      }
      getDb().exec("COMMIT");
    } catch (err) {
      getDb().exec("ROLLBACK");
      throw err;
    }
  },
  /** Metrics for one flag in one environment (default: FLAGSMITH_DEFAULT_ENV). */
  /** Event names the app has sent, other than plain requests: the possible success metrics. */
  successNames(): string[] {
    return (getDb().prepare("SELECT DISTINCT name FROM events WHERE name != 'request' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  },
  metrics(flag: string, opts: { environment?: string; sinceMs?: number; windowMin?: number; successMetric?: string } = {}): Metrics {
    const env = (opts.environment || config.flagsmith.defaultEnvironment).toLowerCase();
    const windowMin = opts.windowMin ?? config.rollout.metricWindowMin;
    const since = Math.max(opts.sinceMs ?? 0, now() - windowMin * 60e3);
    const q = (enabled: number) =>
      getDb()
        .prepare(
          `SELECT COUNT(*) AS requests, SUM(CASE WHEN ok = 0 THEN 1 ELSE 0 END) AS errors, COUNT(DISTINCT user_id) AS users
           FROM events WHERE flag = ? AND environment = ? AND enabled = ? AND name = 'request' AND at >= ?`,
        )
        .get(flag, env, enabled, since) as { requests: number; errors: number | null; users: number };
    const on = q(1);
    const off = q(0);
    let successEvents = 0;
    if (opts.successMetric) {
      const r = getDb()
        .prepare("SELECT COUNT(*) AS n FROM events WHERE flag = ? AND environment = ? AND enabled = 1 AND name = ? AND at >= ?")
        .get(flag, env, opts.successMetric, since) as { n: number };
      successEvents = r.n;
    }
    const errors = on.errors ?? 0;
    return {
      flag,
      windowMin,
      requests: on.requests,
      errors,
      errorRate: on.requests ? (errors / on.requests) * 100 : 0,
      users: on.users,
      successEvents,
      successRate: opts.successMetric && on.users ? (successEvents / on.users) * 100 : null,
      controlRequests: off.requests,
      controlErrorRate: off.requests ? ((off.errors ?? 0) / off.requests) * 100 : null,
    };
  },
  prune(olderThanMs: number) {
    getDb().prepare("DELETE FROM events WHERE at < ?").run(now() - olderThanMs);
  },
};

// ---------- identities reported by the app ----------
export interface IncomingIdentity {
  identifier: string;
  name?: string | null;
  traits?: Record<string, string | number | boolean>;
}
export interface KnownIdentity {
  identifier: string;
  name: string | null;
  traits: Record<string, string | number | boolean>;
}
const traitValue = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
export const identities = {
  upsert(list: IncomingIdentity[]): number {
    const stmt = getDb().prepare(
      `INSERT INTO identities(identifier, name, traits_json, updated_at) VALUES(?,?,?,?)
       ON CONFLICT(identifier) DO UPDATE SET name = excluded.name, traits_json = excluded.traits_json, updated_at = excluded.updated_at`,
    );
    let n = 0;
    getDb().exec("BEGIN");
    try {
      for (const i of list) {
        if (!i || typeof i.identifier !== "string" || !i.identifier || i.identifier.length > 200) continue;
        const traits = Object.fromEntries(Object.entries(i.traits ?? {}).filter(([k, v]) => k.length <= 100 && traitValue(v)).slice(0, 50));
        const name = typeof i.name === "string" && i.name.trim() ? i.name.trim().slice(0, 100) : null;
        stmt.run(i.identifier, name, JSON.stringify(traits), now());
        n++;
      }
      getDb().exec("COMMIT");
    } catch (err) {
      getDb().exec("ROLLBACK");
      throw err;
    }
    return n;
  },
  /** Every identity the app has reported, most recently seen first. */
  all(limit = 2000): KnownIdentity[] {
    const rows = getDb().prepare("SELECT identifier, name, traits_json FROM identities ORDER BY updated_at DESC LIMIT ?").all(limit) as {
      identifier: string;
      name: string | null;
      traits_json: string;
    }[];
    return rows.map((r) => ({ identifier: r.identifier, name: r.name, traits: JSON.parse(r.traits_json) }));
  },
  /** By exact identifier first, then by display name (case-insensitive). */
  find(identifierOrName: string): KnownIdentity | undefined {
    const db = getDb();
    const row = (db.prepare("SELECT identifier, name, traits_json FROM identities WHERE identifier = ?").get(identifierOrName) ??
      db.prepare("SELECT identifier, name, traits_json FROM identities WHERE name = ? COLLATE NOCASE ORDER BY identifier LIMIT 1").get(identifierOrName.trim())) as
      | { identifier: string; name: string | null; traits_json: string }
      | undefined;
    return row && { identifier: row.identifier, name: row.name, traits: JSON.parse(row.traits_json) };
  },
};

// ---------- slack thread memory ----------
export const threads = {
  add(key: string, role: "user" | "assistant", content: string) {
    getDb().prepare("INSERT INTO threads(thread_key, role, content, at) VALUES(?,?,?,?)").run(key, role, content, now());
  },
  recent(key: string, limit = 12): { role: "user" | "assistant"; content: string }[] {
    const rows = getDb()
      .prepare("SELECT role, content FROM threads WHERE thread_key = ? ORDER BY id DESC LIMIT ?")
      .all(key, limit) as { role: "user" | "assistant"; content: string }[];
    return rows.reverse();
  },
};

// ---------- alert dedupe ----------
export const alerts = {
  /** Returns true the first time a key is seen (or after it was resolved). */
  raise(key: string): boolean {
    const r = getDb().prepare("SELECT resolved FROM alerts WHERE key = ?").get(key) as { resolved: number } | undefined;
    const t = now();
    if (!r) {
      getDb().prepare("INSERT INTO alerts(key, first_seen, last_seen) VALUES(?,?,?)").run(key, t, t);
      return true;
    }
    getDb().prepare("UPDATE alerts SET last_seen = ?, resolved = 0 WHERE key = ?").run(t, key);
    return r.resolved === 1;
  },
  /** Mark one alert resolved so it fires again if the problem comes back. */
  resolve(key: string) {
    getDb().prepare("UPDATE alerts SET resolved = 1 WHERE key = ?").run(key);
  },
  resolveMissing(prefix: string, stillActive: Set<string>) {
    const rows = getDb().prepare("SELECT key FROM alerts WHERE key LIKE ? AND resolved = 0").all(prefix + "%") as { key: string }[];
    for (const { key } of rows) {
      if (!stillActive.has(key)) getDb().prepare("UPDATE alerts SET resolved = 1 WHERE key = ?").run(key);
    }
  },
};

// ---------- PR reviews ----------
export interface PrReviewRow {
  pr_number: number;
  head_sha: string | null;
  score: number | null;
  categories_json: string | null;
  commented: number;
  comment_id: number | null;
  feedback: string | null;
  reviewed_at: number;
}
export const prReviews = {
  get(n: number): PrReviewRow | undefined {
    return getDb().prepare("SELECT * FROM pr_reviews WHERE pr_number = ?").get(n) as PrReviewRow | undefined;
  },
  upsert(r: Omit<PrReviewRow, "reviewed_at" | "feedback">) {
    getDb()
      .prepare(
        `INSERT INTO pr_reviews(pr_number, head_sha, score, categories_json, commented, comment_id, reviewed_at) VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(pr_number) DO UPDATE SET head_sha = excluded.head_sha, score = excluded.score, categories_json = excluded.categories_json,
           commented = MAX(pr_reviews.commented, excluded.commented), comment_id = COALESCE(pr_reviews.comment_id, excluded.comment_id), reviewed_at = excluded.reviewed_at`,
      )
      .run(r.pr_number, r.head_sha, r.score, r.categories_json, r.commented, r.comment_id, now());
  },
  withComments(): PrReviewRow[] {
    return getDb().prepare("SELECT * FROM pr_reviews WHERE comment_id IS NOT NULL AND feedback IS NULL").all() as unknown as PrReviewRow[];
  },
  setFeedback(n: number, feedback: string) {
    getDb().prepare("UPDATE pr_reviews SET feedback = ? WHERE pr_number = ?").run(feedback, n);
  },
  weights(): Record<string, number> {
    const rows = getDb().prepare("SELECT category, delta FROM review_weights").all() as { category: string; delta: number }[];
    return Object.fromEntries(rows.map((r) => [r.category, r.delta]));
  },
  adjust(category: string, by: number) {
    getDb()
      .prepare(
        `INSERT INTO review_weights(category, delta) VALUES(?, ?)
         ON CONFLICT(category) DO UPDATE SET delta = MAX(-30, MIN(30, review_weights.delta + excluded.delta))`,
      )
      .run(category, by);
  },
};
