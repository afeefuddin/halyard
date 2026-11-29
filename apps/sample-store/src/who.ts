/**
 * For filming: what shoppers currently get for a flag. Terminal only, not part of the site.
 *   pnpm who                       new checkout, user-1 … user-30
 *   pnpm who holiday_banner        any flag: groups shoppers by what they see
 *   pnpm who holiday_banner 100
 */
import { FLAG } from "./checkout.js";
import { flagsFor } from "./flags.js";
import { displayName, traitsFor } from "./shoppers.js";

const args = process.argv.slice(2).filter((a) => a !== "--");
const flag = args.find((a) => !/^\d+$/.test(a)) ?? FLAG;
const count = Number(args.find((a) => /^\d+$/.test(a)) ?? 30);
const base = `http://${process.env.STORE_HOST ?? "127.0.0.1"}:${process.env.STORE_PORT ?? 4200}`;
const ids = Array.from({ length: count }, (_, i) => `user-${i + 1}`);

const seen = await Promise.all(
  ids.map(async (id) => {
    const f = await flagsFor(id);
    const on = f.isFeatureEnabled(flag);
    const value = on ? f.getFeatureValue(flag) : null;
    return { id, key: on ? `ON${value === null || value === undefined || value === "" ? "" : `  "${value}"`}` : "OFF" };
  }),
);

const groups = new Map<string, string[]>();
for (const s of seen) groups.set(s.key, [...(groups.get(s.key) ?? []), s.id]);

const label = (id: string) => {
  const t = traitsFor(id);
  return `${displayName(id).padEnd(8)} ${t ? `${t.country} ${t.plan.padEnd(4)} ${t.device.padEnd(7)}` : ""} ${base}/?user=${id}`;
};

console.log(`${flag} for ${count} shoppers:\n`);
for (const [key, members] of [...groups].sort((a, b) => a[1].length - b[1].length)) {
  console.log(`${key}  (${members.length})`);
  for (const id of members.slice(0, 8)) console.log(`  ${label(id)}`);
  if (members.length > 8) console.log(`  … and ${members.length - 8} more`);
  console.log();
}
process.exit(0);
