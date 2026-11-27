// Sends one event per request to Halyard so it can compute error rates for users with a flag on vs off.
const HALYARD_URL = process.env.HALYARD_EVENTS_URL ?? `http://127.0.0.1:${process.env.HALYARD_PORT ?? 4100}/events`;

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

let buffer: Event[] = [];
let failing = false; // log the first failure of a streak, and the recovery, not every batch

export function track(e: Event) {
  buffer.push({ ...e, at: Date.now() });
}

setInterval(async () => {
  if (!buffer.length) return;
  const batch = buffer;
  buffer = [];
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (process.env.HALYARD_EVENTS_TOKEN) headers.Authorization = `Bearer ${process.env.HALYARD_EVENTS_TOKEN}`;
    const res = await fetch(HALYARD_URL, { method: "POST", headers, body: JSON.stringify(batch) });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 120)}`);
    if (failing) console.log(`[store] events reaching Halyard again at ${HALYARD_URL}`);
    failing = false;
  } catch (e) {
    // Halyard not running or rejecting events: drop the batch, the store keeps working.
    if (!failing) console.warn(`[store] can't send events to Halyard at ${HALYARD_URL} (${(e as Error).message}${(e as { cause?: Error }).cause ? `: ${(e as { cause?: Error }).cause!.message}` : ""}). Rollout health checks won't see this traffic.`);
    failing = true;
  }
}, 1000).unref();
