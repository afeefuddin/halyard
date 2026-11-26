import { Flagsmith, type Flags } from "flagsmith-nodejs";

const environmentKey = process.env.STORE_FLAGSMITH_ENV_KEY ?? "";
if (!environmentKey) {
  console.error("Set STORE_FLAGSMITH_ENV_KEY (the environment key of the environment Halyard rolls out in, e.g. production).");
  process.exit(1);
}

export const flagsmith = new Flagsmith({ environmentKey, requestTimeoutSeconds: 5 });

// Short cache so simulated traffic doesn't hammer the API, while rollout changes still show within seconds.
const cache = new Map<string, { at: number; flags: Flags }>();
const TTL = Number(process.env.STORE_FLAG_CACHE_MS ?? 5000);

export async function flagsFor(userId: string): Promise<Flags> {
  const hit = cache.get(userId);
  if (hit && Date.now() - hit.at < TTL) return hit.flags;
  const flags = await flagsmith.getIdentityFlags(userId);
  cache.set(userId, { at: Date.now(), flags });
  return flags;
}
