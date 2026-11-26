/**
 * Step 0: check every external dependency before relying on it.
 *   pnpm probe            read-only checks
 *   pnpm probe --write    also creates a test segment and changes its split
 */
import { config, enabled, missing } from "./config.js";
import { flagsmith, rolloutSegmentName } from "./flagsmith/client.js";
import { mcp } from "./flagsmith/mcp.js";
import { complete } from "./agent/llm.js";
import { scanFlagUsages } from "./code/refs.js";

const write = process.argv.includes("--write");
const ok = (m: string) => console.log(`  \x1b[32m✔\x1b[0m ${m}`);
const bad = (m: string) => console.log(`  \x1b[31m✘\x1b[0m ${m}`);
const info = (m: string) => console.log(`    ${m}`);
let failures = 0;

async function check(name: string, fn: () => Promise<string | void>) {
  try {
    const r = await fn();
    ok(name + (r ? `: ${r}` : ""));
  } catch (e) {
    failures++;
    bad(`${name}: ${(e as Error).message}`);
  }
}

const NEEDED_TOOLS = [
  "list_environments",
  "list_project_features",
  "list_feature_segments",
  "list_project_segments",
  "get_project_segment",
  "create_project_segment",
  "update_project_segment",
  "create_segment_override",
  "create_environment_feature_version",
  "get_feature_flag",
  "update_feature",
];

async function main() {
  console.log("\nConfig");
  for (const f of ["flagsmith", "llm", "slack", "github"] as const) {
    if (enabled(f)) ok(f);
    else bad(`${f}: missing ${missing(f).join(", ")}`);
  }
  if (!enabled("flagsmith")) process.exit(1);

  console.log("\nFlagsmith MCP server");
  await check("connect", async () => {
    await mcp.connect();
    return `${mcp.toolNames().length} tools`;
  });
  const absent = NEEDED_TOOLS.filter((t) => !mcp.has(t));
  if (absent.length) {
    failures++;
    bad(`missing tools: ${absent.join(", ")}`);
  } else ok("all tools Halyard needs are present");
  if (process.argv.includes("--schemas")) for (const t of NEEDED_TOOLS) info(`${t}: ${JSON.stringify(mcp.toolSchema(t))?.slice(0, 400)}`);

  let envName = config.flagsmith.defaultEnvironment;
  await check("environments", async () => {
    const envs = await flagsmith.environments();
    const e = await flagsmith.env(envName);
    envName = e.name;
    return envs.map((x) => `${x.name}${x.use_v2_feature_versioning ? " (v2 versioning)" : ""}`).join(", ");
  });
  let sampleFlag = "";
  await check(`features in ${envName}`, async () => {
    const fs = await flagsmith.features(envName);
    sampleFlag = fs[0]?.name ?? "";
    for (const f of fs.slice(0, 8)) info(`${f.name}: ${f.environment_feature_state ? (f.environment_feature_state.enabled ? "ON" : "off") : "?"} · updated ${f.environment_feature_state?.updated_at ?? "?"}`);
    if (fs.length && !fs[0].environment_feature_state) return `${fs.length} flags, but no per-environment state was returned (check list_project_features args)`;
    return `${fs.length} flags`;
  });
  await check("identity lookup with reason (Edge API)", async () => {
    const flags = await flagsmith.identityFlags(envName, "halyard-probe-user");
    const withReason = flags.filter((f) => f.reason).length;
    for (const f of flags.slice(0, 5)) info(`${f.feature.name}: ${f.enabled} (${f.reason ?? "no reason"})`);
    return `${flags.length} flags, ${withReason} with a reason`;
  });
  await check("audit log (REST)", async () => {
    const rows = await flagsmith.auditLog({ limit: 5 });
    for (const r of rows) info(`${r.at} ${r.author}: ${r.log}`);
    return `${rows.length} recent entries`;
  });
  if (sampleFlag) {
    await check(`code references for ${sampleFlag}`, async () => {
      const f = await flagsmith.requireFeature(sampleFlag, envName);
      const refs = await flagsmith.codeReferences(f.id);
      return refs ? `${refs.code_references?.length ?? 0} refs from Flagsmith` : "not set up in Flagsmith (Halyard scans the repo itself)";
    });
  }
  await check("experiments", async () => `${(await flagsmith.experiments(envName)).length} experiments`);

  if (write) {
    console.log("\nWrite checks (creates segment halyard_rollout_probe__<env>)");
    await check("create segment + set % split + read back", async () => {
      const seg = await flagsmith.findOrCreateRolloutSegment("probe", envName);
      await flagsmith.setSplit(seg.id, 5);
      const a = await flagsmith.getSplit(seg.id);
      await flagsmith.setSplit(seg.id, 25);
      const b = await flagsmith.getSplit(seg.id);
      if (a !== 5 || b !== 25) throw new Error(`expected 5 then 25, read ${a} then ${b}`);
      await flagsmith.setSplit(seg.id, 0);
      return `segment #${seg.id} (${rolloutSegmentName("probe", envName)}) 5% → 25% → 0% OK. Delete it in the dashboard when done.`;
    });
  }

  console.log("\nRepo");
  await check("flag usages in code", async () => {
    const refs = await scanFlagUsages();
    return `${refs.length} usages of ${new Set(refs.map((r) => r.flag)).size} flags in ${config.codeDirs.join(", ")}`;
  });

  console.log("\nLLM proxy");
  if (enabled("llm")) {
    await check(`chat completion with ${config.llm.model}`, async () => {
      const m = await complete(
        [{ role: "user", content: "Call the ping tool." }],
        [{ type: "function", function: { name: "ping", description: "ping", parameters: { type: "object", properties: {} } } }],
      );
      if (!m.tool_calls?.length) throw new Error(`model replied without calling the tool: ${m.content?.slice(0, 100)}`);
      return "tool calling works";
    });
  } else bad("skipped (not configured)");

  await mcp.close();
  console.log(failures ? `\n${failures} check(s) failed.` : "\nAll checks passed.");
  process.exit(failures ? 1 : 0);
}

main();
