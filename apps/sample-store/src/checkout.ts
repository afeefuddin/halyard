import { flagsFor } from "./flags.js";
import { track } from "./telemetry.js";
import { chargeCard } from "./payments.js";

// Error injection for the demo (set from the simulator): only the NEW checkout breaks.
export const chaos = { newCheckoutErrorRate: 0 };

// Which Flagsmith environment STORE_FLAGSMITH_ENV_KEY belongs to, so Halyard attributes metrics correctly.
const environment = process.env.STORE_ENVIRONMENT ?? process.env.FLAGSMITH_DEFAULT_ENV ?? "production";

// The flag that switches to the new checkout (override to test with a throwaway flag).
export const FLAG = process.env.STORE_CHECKOUT_FLAG ?? "new_checkout";

export interface CheckoutResult {
  flow: "new" | "legacy";
  ok: boolean;
  completed: boolean;
  total: number;
}

async function legacyCheckout(userId: string, cart: number[]): Promise<CheckoutResult> {
  const total = cart.reduce((a, b) => a + b, 0);
  await chargeCard(userId, total, "tok_saved_card");
  return { flow: "legacy", ok: true, completed: Math.random() < 0.6, total };
}

function newCheckout(cart: number[]): CheckoutResult {
  if (Math.random() < chaos.newCheckoutErrorRate) throw new Error("payment provider timeout");
  const total = cart.reduce((a, b) => a + b, 0);
  return { flow: "new", ok: true, completed: Math.random() < 0.7, total };
}

export async function checkout(userId: string, cart: number[]): Promise<CheckoutResult> {
  const flags = await flagsFor(userId);
  const enabled = flags.isFeatureEnabled(FLAG);
  try {
    const result = enabled ? newCheckout(cart) : await legacyCheckout(userId, cart);
    track({ user_id: userId, flag: FLAG, environment, enabled, ok: true });
    if (result.completed) track({ user_id: userId, flag: FLAG, environment, enabled, name: "checkout_completed" });
    return result;
  } catch (e) {
    track({ user_id: userId, flag: FLAG, environment, enabled, ok: false });
    throw e;
  }
}
