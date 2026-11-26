import { registerRolloutExecutors } from "../runner/rollout.js";
import { registerCheckExecutors } from "../checks/run.js";
import { registerCleanupExecutors } from "../github/cleanup.js";
import { registerFlagsmithCallExecutor } from "../flagsmith/generic.js";
import { missingExecutors } from "./core.js";

let done = false;

/** Wire every approval kind to the plain code that runs it. Throws if any kind is left without one. */
export function registerAllExecutors() {
  if (done) return;
  registerRolloutExecutors();
  registerCheckExecutors();
  registerCleanupExecutors();
  registerFlagsmithCallExecutor();
  const missing = missingExecutors();
  if (missing.length) throw new Error(`No executor registered for approval kinds: ${missing.join(", ")}`);
  done = true;
}
