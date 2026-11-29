/**
 * Demo shoppers. user-N always gets the same name and traits, so segments like
 * "country = IN" or "plan = pro" match the same people on every run.
 *
 *   user-1 Sam    US  free  desktop      user-3 Leo   US  pro   desktop
 *   user-2 Priya  IN  pro   mobile       user-4 Maya  IN  free  mobile
 */
const NAMES = ["Sam", "Priya", "Leo", "Maya", "Omar", "Zoe", "Kenji", "Ana", "Noah", "Ivy", "Ravi", "Lena", "Theo", "Aisha", "Ben", "Mei"];
const COUNTRIES = ["US", "IN", "US", "IN", "GB", "IN", "US", "DE"];
const PLANS = ["free", "pro", "pro", "free"];
const DEVICES = ["desktop", "mobile"];

export type Traits = { country: string; plan: string; device: string };

function shopperNumber(user: string): number | null {
  const n = Number(/^user-(\d+)$/.exec(user)?.[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

/** Unique per shopper: user-2 is "Priya", user-18 is "Priya 2", so Halyard can look people up by name. */
export function displayName(user: string): string {
  const n = shopperNumber(user);
  if (!n) return user;
  const round = Math.floor((n - 1) / NAMES.length);
  return NAMES[(n - 1) % NAMES.length] + (round ? ` ${round + 1}` : "");
}

/** null for ids that aren't demo shoppers (e.g. "anonymous"): they get no traits. */
export function traitsFor(user: string): Traits | null {
  const n = shopperNumber(user);
  if (!n) return null;
  return { country: COUNTRIES[(n - 1) % COUNTRIES.length], plan: PLANS[(n - 1) % PLANS.length], device: DEVICES[(n - 1) % DEVICES.length] };
}
