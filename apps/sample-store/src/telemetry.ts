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
    await fetch(HALYARD_URL, { method: "POST", headers, body: JSON.stringify(batch) });
  } catch {
    // Halyard not running: drop the batch, the store keeps working
  }
}, 1000).unref();
