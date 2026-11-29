import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(here, "../../..");

function str(name: string, fallback = ""): string {
  return (process.env[name] ?? fallback).trim();
}
function num(name: string, fallback: number): number {
  const v = process.env[name];
  if (!v) return fallback;
  const n = Number(v);
  if (Number.isNaN(n)) throw new Error(`${name} must be a number, got "${v}"`);
  return n;
}
function bool(name: string, fallback: boolean): boolean {
  const v = process.env[name];
  if (!v) return fallback;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

export const config = {
  flagsmith: {
    apiKey: str("FLAGSMITH_API_KEY"),
    projectId: num("FLAGSMITH_PROJECT_ID", 0),
    mcpUrl: str("FLAGSMITH_MCP_URL", "https://mcp.flagsmith.com"),
    apiUrl: str("FLAGSMITH_API_URL", "https://api.flagsmith.com"),
    edgeUrl: str("FLAGSMITH_EDGE_URL", "https://edge.api.flagsmith.com"),
    dashboardUrl: str("FLAGSMITH_DASHBOARD_URL", "https://app.flagsmith.com"),
    defaultEnvironment: str("FLAGSMITH_DEFAULT_ENV", "production"),
  },
  slack: {
    botToken: str("SLACK_BOT_TOKEN"),
    appToken: str("SLACK_APP_TOKEN"),
    channelId: str("SLACK_CHANNEL_ID"),
  },
  github: {
    token: str("GITHUB_TOKEN"),
    /** GitHub App (preferred: posts as "<app>[bot]" instead of a person). */
    appId: str("GITHUB_APP_ID"),
    appKeyPath: path.resolve(ROOT_DIR, str("GITHUB_APP_PRIVATE_KEY_PATH", "github-app.pem")),
    repo: str("GITHUB_REPO"), // "owner/name"
    baseBranch: str("GITHUB_BASE_BRANCH", "main"),
  },
  llm: {
    baseUrl: str("LLM_BASE_URL"),
    apiKey: str("LLM_API_KEY", "placeholder"),
    model: str("LLM_MODEL"),
    /** Tried in order when the main model is overloaded or down (comma-separated). */
    fallbackModels: str("LLM_FALLBACK_MODELS").split(",").map((m) => m.trim()).filter(Boolean),
  },
  repoDir: path.resolve(ROOT_DIR, str("REPO_DIR", ".")),
  codeDirs: str("CODE_DIRS", "apps/sample-store/src").split(",").map((s) => s.trim()).filter(Boolean),
  dbPath: str("DB_PATH") === ":memory:" ? ":memory:" : path.resolve(ROOT_DIR, str("DB_PATH", "data/halyard.db")),
  httpPort: num("HALYARD_PORT", 4100),
  httpHost: str("HALYARD_HOST", "127.0.0.1"),
  /** Shared secret the app must send to POST /events. Required when HALYARD_HOST isn't loopback. */
  eventsToken: str("HALYARD_EVENTS_TOKEN"),
  cleanupEngine: str("CLEANUP_ENGINE", "auto") as "auto" | "codex" | "llm",
  codexCmd: str("CODEX_CMD", "codex"),
  timers: {
    runnerTickSec: num("RUNNER_TICK_SEC", 30),
    checkinMin: num("CHECKIN_MIN", 15),
    dailyHour: num("DAILY_HOUR", 9),
    prPollSec: num("PR_POLL_SEC", 60),
    reminderMin: num("REMINDER_MIN", 30),
  },
  review: {
    threshold: num("REVIEW_THRESHOLD", 60),
  },
  rollout: {
    minSamples: num("ROLLOUT_MIN_SAMPLES", 20),
    metricWindowMin: num("ROLLOUT_WINDOW_MIN", 10),
    // demo helper: scale "30m" in plans down (e.g. 60 = minutes become seconds)
    timeScale: num("TIME_SCALE", 1),
  },
  demoMode: bool("DEMO_MODE", false),
};

export type FeatureName = "flagsmith" | "slack" | "github" | "llm";

export function missing(feature: FeatureName): string[] {
  const m: string[] = [];
  if (feature === "flagsmith") {
    if (!config.flagsmith.apiKey) m.push("FLAGSMITH_API_KEY");
    if (!config.flagsmith.projectId) m.push("FLAGSMITH_PROJECT_ID");
  }
  if (feature === "slack") {
    if (!config.slack.botToken) m.push("SLACK_BOT_TOKEN");
    if (!config.slack.appToken) m.push("SLACK_APP_TOKEN");
    if (!config.slack.channelId) m.push("SLACK_CHANNEL_ID");
  }
  if (feature === "github") {
    if (!config.github.token && !(config.github.appId && fs.existsSync(config.github.appKeyPath))) m.push("GITHUB_APP_ID + github-app.pem (or GITHUB_TOKEN)");
    if (!config.github.repo) m.push("GITHUB_REPO");
  }
  if (feature === "llm") {
    if (!config.llm.baseUrl) m.push("LLM_BASE_URL");
    if (!config.llm.model) m.push("LLM_MODEL");
  }
  return m;
}

export function enabled(feature: FeatureName): boolean {
  return missing(feature).length === 0;
}
