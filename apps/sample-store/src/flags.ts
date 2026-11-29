import { Flagsmith, type Flags } from "flagsmith-nodejs";
import { traitsFor } from "./shoppers.js";
import { identify } from "./telemetry.js";

// A server-side key (ser.…) lets the store evaluate flags in memory: no API call per shopper,
// so checking many shoppers is cheap. Without it we ask Flagsmith per shopper, with a short cache.
const serverKey = process.env.STORE_FLAGSMITH_SERVER_KEY ?? "";
const environmentKey = serverKey || (process.env.STORE_FLAGSMITH_ENV_KEY ?? "");
if (!environmentKey) {
  console.error("Set STORE_FLAGSMITH_ENV_KEY (the environment key of the environment Halyard rolls out in, e.g. production).");
  process.exit(1);
}

export const localEvaluation = !!serverKey;

export const flagsmith = new Flagsmith({
  environmentKey,
  requestTimeoutSeconds: 5,
  ...(localEvaluation ? { enableLocalEvaluation: true, environmentRefreshIntervalSeconds: Number(process.env.STORE_FLAG_REFRESH_S ?? 2) } : {}),
});

const cache = new Map<string, { at: number; flags: Flags }>();
const TTL = Number(process.env.STORE_FLAG_CACHE_MS ?? 5000);

/** A shopper's flags, evaluated with their traits so trait-based segments (country, plan…) match. */
export async function flagsFor(userId: string): Promise<Flags> {
  const traits = traitsFor(userId) ?? undefined;
  // Tell Halyard who this is, so "why does Priya see X?" is evaluated with the same traits.
  identify(userId, traits);
  if (localEvaluation) return flagsmith.getIdentityFlags(userId, traits);
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL) return hit.flags;
  const flags = await flagsmith.getIdentityFlags(userId, traits);
  cache.set(userId, { at: Date.now(), flags });
  return flags;
}
