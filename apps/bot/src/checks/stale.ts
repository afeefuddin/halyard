import type { Feature } from "../flagsmith/client.js";
import { parseDuration, type Rollout } from "../types.js";

export interface StaleFlag {
  flag: string;
  keep: "on" | "off";
  reason: string;
  ownerHint?: string | null;
}

/**
 * Pure rules for "this flag is probably dead". Kept free of I/O so it's easy to test.
 *  - a Halyard rollout reached 100% more than `stale_after_full_rollout` ago
 *  - fully on (or fully off) with no segment/identity overrides and unchanged for `staleDays`
 *  - its Flagsmith experiment is completed
 */
export function findStale(input: {
  features: Feature[];
  completedRollouts: Rollout[];
  completedExperimentFeatureIds?: Set<number>;
  staleDays: number;
  now: number;
}): StaleFlag[] {
  const out: StaleFlag[] = [];
  const byFlag = new Map<string, Rollout>();
  for (const r of input.completedRollouts) if (r.state === "completed") byFlag.set(r.flag, r);

  for (const f of input.features) {
    if (f.is_archived) continue;
    const r = byFlag.get(f.name);
    if (r) {
      const after = parseDuration(r.plan.stale_after_full_rollout);
      const age = input.now - r.updated_at;
      if (age >= after) {
        out.push({ flag: f.name, keep: "on", reason: `At 100% for ${Math.floor(age / 86400e3)} days (plan says stale after ${r.plan.stale_after_full_rollout})`, ownerHint: r.owner });
      }
      continue;
    }
    if (input.completedExperimentFeatureIds?.has(f.id)) {
      out.push({ flag: f.name, keep: "on", reason: "Its experiment is finished" });
      continue;
    }
    const s = f.environment_feature_state;
    if (!s) continue;
    if ((f.num_segment_overrides ?? 0) > 0 || (f.num_identity_overrides ?? 0) > 0) continue;
    const changed = Date.parse(
      (f.last_modified_in_current_environment as string | undefined) ?? (s.updated_at as string | undefined) ?? f.created_date ?? "",
    );
    if (Number.isNaN(changed)) continue;
    const days = Math.floor((input.now - changed) / 86400e3);
    if (days < input.staleDays) continue;
    out.push({
      flag: f.name,
      keep: s.enabled ? "on" : "off",
      reason: `${s.enabled ? "On" : "Off"} for everyone, unchanged for ${days} days`,
    });
  }
  return out;
}
