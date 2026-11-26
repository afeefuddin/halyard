import type { CodeRef } from "../code/refs.js";
import type { Feature } from "../flagsmith/client.js";
import type { Rollout } from "../types.js";

export type Drift =
  | { type: "archived_in_code"; flag: string; refs: CodeRef[]; featureId: number }
  | { type: "deleted_in_code"; flag: string; refs: CodeRef[] }
  | { type: "missing_in_flagsmith"; flag: string; refs: CodeRef[] }
  | { type: "manual_split_change"; flag: string; rollout: Rollout; expected: number; actual: number }
  | { type: "default_turned_on"; flag: string; rollout: Rollout }
  | { type: "segment_rules_changed"; flag: string; rollout: Rollout };

/** Code vs Flagsmith. `seen` = flags Halyard has seen in Flagsmith before (to tell "deleted" from "never created"). */
export function codeDrift(refs: CodeRef[], features: Feature[], seen: Set<string>): Drift[] {
  const byName = new Map(features.map((f) => [f.name, f]));
  const grouped = new Map<string, CodeRef[]>();
  for (const r of refs) grouped.set(r.flag, [...(grouped.get(r.flag) ?? []), r]);
  const out: Drift[] = [];
  for (const [flag, rs] of grouped) {
    const f = byName.get(flag);
    if (f?.is_archived) out.push({ type: "archived_in_code", flag, refs: rs, featureId: f.id });
    else if (!f && seen.has(flag)) out.push({ type: "deleted_in_code", flag, refs: rs });
    else if (!f) out.push({ type: "missing_in_flagsmith", flag, refs: rs });
  }
  return out;
}

/** Someone changed a Halyard rollout by hand (in the dashboard). */
export function rolloutDrift(r: Rollout, actualSplit: number | null, defaultEnabled: boolean | undefined, expected: number): Drift[] {
  const out: Drift[] = [];
  if (actualSplit !== null && Math.abs(actualSplit - expected) > 0.01) out.push({ type: "manual_split_change", flag: r.flag, rollout: r, expected, actual: actualSplit });
  if (defaultEnabled) out.push({ type: "default_turned_on", flag: r.flag, rollout: r });
  return out;
}

export function driftKey(d: Drift): string {
  if (d.type === "manual_split_change") return `drift:${d.type}:${d.flag}:${d.actual}`;
  return `drift:${d.type}:${d.flag}`;
}

export function describe(d: Drift): string {
  const where = "refs" in d ? d.refs.slice(0, 3).map((r) => `\`${r.file}:${r.line}\``).join(", ") : "";
  switch (d.type) {
    case "archived_in_code":
      return `*${d.flag}* is archived in Flagsmith but the code still checks it (${where}).`;
    case "deleted_in_code":
      return `*${d.flag}* was deleted from Flagsmith but the code still checks it (${where}). It now silently falls back to its default.`;
    case "missing_in_flagsmith":
      return `*${d.flag}* is used in code (${where}) but doesn't exist in Flagsmith. Typo or missed setup?`;
    case "manual_split_change":
      return `*${d.flag}* rollout was changed outside the plan: it's at *${d.actual}%*, the plan says *${d.expected}%* (stage ${d.rollout.stage_index + 1}/${d.rollout.plan.stages.length}).`;
    case "segment_rules_changed":
      return `*${d.flag}* rollout segment has rules Halyard didn't write, so the rollout percentage (and a rollback) may not mean what it says. Roll back to reset it, or pause and fix it in Flagsmith.`;
    case "default_turned_on":
      return `*${d.flag}* was turned ON for everyone in ${d.rollout.environment} while rollout #${d.rollout.id} is running, so the rollout no longer controls who gets it.`;
  }
}
