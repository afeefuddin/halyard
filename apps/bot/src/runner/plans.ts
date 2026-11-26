import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { config } from "../config.js";
import { RolloutPlanSchema, type RolloutPlan } from "../types.js";

export const plansDir = () => path.join(config.repoDir, ".flags");
const file = (flag: string) => path.join(plansDir(), `${flag.replace(/[^A-Za-z0-9_.-]/g, "_")}.yml`);

export function parsePlan(input: string | Record<string, unknown>): RolloutPlan {
  const raw = typeof input === "string" ? YAML.parse(input) : input;
  const plan = RolloutPlanSchema.parse(raw);
  const stages = [...plan.stages].sort((a, b) => a - b);
  if (stages.join() !== plan.stages.join()) throw new Error("stages must go up, e.g. [5, 25, 50, 100]");
  if (stages[stages.length - 1] !== 100) plan.stages = [...stages, 100];
  return plan;
}

export function planToYaml(plan: RolloutPlan): string {
  const out = { ...plan, rollback_if: { error_rate_above: `${plan.rollback_if.error_rate_above}%` } };
  return YAML.stringify(out);
}

export function savePlan(plan: RolloutPlan): string {
  fs.mkdirSync(plansDir(), { recursive: true });
  const f = file(plan.flag);
  fs.writeFileSync(f, `# Managed by Halyard. Edit through Slack (/rollout ${plan.flag}).\n` + planToYaml(plan));
  return path.relative(config.repoDir, f);
}

export function loadPlan(flag: string): RolloutPlan | null {
  try {
    return parsePlan(fs.readFileSync(file(flag), "utf8"));
  } catch {
    return null;
  }
}

export function listPlans(): RolloutPlan[] {
  if (!fs.existsSync(plansDir())) return [];
  return fs
    .readdirSync(plansDir())
    .filter((f) => f.endsWith(".yml") || f.endsWith(".yaml"))
    .flatMap((f) => {
      try {
        return [parsePlan(fs.readFileSync(path.join(plansDir(), f), "utf8"))];
      } catch {
        return [];
      }
    });
}

export function planPath(flag: string) {
  return path.relative(config.repoDir, file(flag));
}
