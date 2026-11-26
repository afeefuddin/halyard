import { config, enabled, missing } from "./config.js";
import { logger } from "./log.js";
import { getDb, kvClaim } from "./store/db.js";
import { mcp } from "./flagsmith/mcp.js";
import { startHttp } from "./http/server.js";
import { startScheduler } from "./scheduler.js";
import { createSlackApp } from "./slack/app.js";
import { post } from "./slack/post.js";
import { registerAllExecutors } from "./approvals/registry.js";

const log = logger("main");

async function main() {
  registerAllExecutors(); // throws if any approval kind has nothing to run it
  getDb();
  for (const f of ["flagsmith", "slack", "llm", "github"] as const) {
    if (!enabled(f)) log.warn(`${f} not configured (missing ${missing(f).join(", ")})`);
  }
  if (!enabled("flagsmith")) {
    log.error("Flagsmith is required. Copy .env.example to .env and fill in FLAGSMITH_API_KEY and FLAGSMITH_PROJECT_ID.");
    process.exit(1);
  }
  await mcp.connect();
  startHttp();

  if (enabled("slack")) {
    const app = createSlackApp();
    await app.start();
    log.info("Slack connected (Socket Mode)");
    // Introduce ourselves once per database, not on every restart.
    // Claimed before posting: a crash mid-post means no welcome rather than two.
    if (kvClaim("welcomed", new Date().toISOString())) {
      await post(":wave: Hi, I'm Halyard. Type `/halyard help` to see what I can do.").catch((e) => log.warn("hello message failed", e));
    }
  } else {
    log.warn("Slack not configured: running headless (messages go to this console)");
  }
  startScheduler();
  log.info(`Halyard ready · project ${config.flagsmith.projectId} · repo ${config.repoDir}`);
}

process.on("unhandledRejection", (e) => log.error("unhandled rejection", e));
main().catch((e) => {
  log.error("fatal", e);
  process.exit(1);
});
