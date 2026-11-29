/**
 * For filming: which shoppers currently get the new checkout. Terminal only, not part of the site.
 *   pnpm who            (checks user-1 … user-30)
 *   pnpm who 100
 */
import { FLAG } from "./checkout.js";
import { flagsFor } from "./flags.js";
import { displayName } from "./pages.js";

const count = Number(process.argv.slice(2).find((a) => a !== "--") ?? 30);
const port = process.env.STORE_PORT ?? 4200;
const ids = Array.from({ length: count }, (_, i) => `user-${i + 1}`);
const on = (await Promise.all(ids.map(async (id) => ((await flagsFor(id)).isFeatureEnabled(FLAG) ? id : null)))).filter(Boolean) as string[];

console.log(`${on.length} of ${count} shoppers get the new checkout (${FLAG}).`);
for (const id of on) console.log(`  ${displayName(id).padEnd(6)} http://127.0.0.1:${port}/?user=${id}`);
const off = ids.find((id) => !on.includes(id));
if (off) console.log(`One who doesn't: ${displayName(off)}  http://127.0.0.1:${port}/?user=${off}`);
process.exit(0);
