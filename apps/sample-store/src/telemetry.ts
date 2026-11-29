// Sends one event per request to Halyard so it can compute error rates for users with a flag on vs off,
// and tells Halyard each shopper's name and traits so its answers use the same targeting as the store.
import { displayName, type Traits } from "./shoppers.js";

const HALYARD_URL = process.env.HALYARD_EVENTS_URL ?? `http://127.0.0.1:${process.env.HALYARD_PORT ?? 4100}/events`;
const IDENTITIES_URL = HALYARD_URL.replace(/\/events\/?$/, "/identities");

interface Event {
  user_id: string;
  flag: string;
  environment?: string;
  enabled: boolean;
  variant?: string | null;
  name?: string;
  ok?: boolean;
  at?: number;
}

interface Identity {
  identifier: string;
  name: string;
  traits: Traits | Record<string, never>;
}

let buffer: Event[] = [];
let failing = false; // log the first failure of a streak, and the recovery, not every batch
const reported = new Set<string>();
const pending = new Map<string, Identity>();

export function track(e: Event) {
  buffer.push({ ...e, at: Date.now() });
}

/** Queue a shopper's identity for Halyard. Each shopper is sent once per store run (retried until Halyard takes it). */
export function identify(userId: string, traits: Traits | undefined) {
  if (reported.has(userId) || pending.has(userId)) return;
  pending.set(userId, { identifier: userId, name: displayName(userId), traits: traits ?? {} });
}

async function post(url: string, body: unknown) {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (process.env.HALYARD_EVENTS_TOKEN) headers.Authorization = `Bearer ${process.env.HALYARD_EVENTS_TOKEN}`;
  const res = await fetch(url, { method: "POST", headers, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
}

async function flushEvents() {
  if (!buffer.length) return;
  const batch = buffer;
  buffer = [];
  try {
    await post(HALYARD_URL, batch);
    if (failing) console.log(`[store] events reaching Halyard again at ${HALYARD_URL}`);
    failing = false;
  } catch (e) {
    // Halyard not running or rejecting events: drop the batch, the store keeps working.
    if (!failing) console.warn(`[store] can't send events to Halyard at ${HALYARD_URL} (${(e as Error).message}${(e as { cause?: Error }).cause ? `: ${(e as { cause?: Error }).cause!.message}` : ""}). Rollout health checks won't see this traffic.`);
    failing = true;
  }
}

async function flushIdentities() {
  if (!pending.size) return;
  const people = [...pending.values()];
  try {
    await post(IDENTITIES_URL, people);
    for (const p of people) {
      pending.delete(p.identifier);
      reported.add(p.identifier);
    }
  } catch {
    // Kept queued and retried next second; the events warning above already covers "Halyard is down".
  }
}

setInterval(() => void Promise.all([flushEvents(), flushIdentities()]), 1000).unref();
