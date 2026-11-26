/**
 * Creates the demo flags in your Flagsmith project (skips ones that exist).
 *   pnpm seed
 */
import { config, enabled } from "./config.js";
import { flagsmith } from "./flagsmith/client.js";
import { mcp } from "./flagsmith/mcp.js";

const FLAGS = [
  { name: "new_checkout", default_enabled: false, description: "New one-page checkout. Rolled out by Halyard." },
  { name: "holiday_banner", default_enabled: true, initial_value: "Holiday sale: 20% off", description: "Seasonal banner on the home page." },
  { name: "search_v2", default_enabled: true, description: "Vector search. Fully on for months: a cleanup candidate." },
  { name: "headline_experiment", default_enabled: true, initial_value: "Shop the sale", description: "Headline copy test." },
];

async function main() {
  if (!enabled("flagsmith")) throw new Error("Set FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID first");
  await mcp.connect();
  const existing = new Set((await flagsmith.features(undefined, { includeArchived: true })).map((f) => f.name));
  for (const f of FLAGS) {
    if (existing.has(f.name)) {
      console.log(`= ${f.name} exists`);
      continue;
    }
    await mcp.call("create_feature", { path: { project_pk: config.flagsmith.projectId }, body: f });
    console.log(`+ created ${f.name}`);
  }
  console.log("\nAlso try: archive holiday_banner in the dashboard to see drift detection, and set STALE_DAYS=0 to make search_v2 show up in the cleanup scan.");
  await mcp.close();
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
