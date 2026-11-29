/**
 * Interactive .env wizard. Re-run any time: Enter keeps the current value.
 *   pnpm run configure
 * Creates .env from .env.example, asks for each value, looks up Flagsmith projects/environments
 * and LLM models where it can, then offers to run the probe and seed the demo flags.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const ENV = path.join(ROOT, ".env");
const EXAMPLE = path.join(ROOT, ".env.example");

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;
const ok = (s: string) => console.log(`  \x1b[32m✔\x1b[0m ${s}`);
const warn = (s: string) => console.log(`  \x1b[33m!\x1b[0m ${s}`);

// ---------- .env file editing (keeps comments and order) ----------

if (!fs.existsSync(ENV)) {
  fs.copyFileSync(EXAMPLE, ENV);
  console.log(`Created .env from .env.example`);
}
const lines = fs.readFileSync(ENV, "utf8").split("\n");
const keyRe = (k: string) => new RegExp(`^\\s*${k}=(.*)$`);
const commentedRe = (k: string) => new RegExp(`^\\s*#\\s*${k}=`);

/** Placeholder values from .env.example count as empty. */
const PLACEHOLDERS = new Set(["ser.xxxxxxxx", "12345", "xoxb-", "xapp-", "C0123456789", "owner/halyard", "placeholder"]);

function get(k: string): string {
  for (const l of lines) {
    const m = l.match(keyRe(k));
    if (m) {
      const v = m[1].trim().replace(/^["']|["']$/g, "");
      return PLACEHOLDERS.has(v) ? "" : v;
    }
  }
  return "";
}
function set(k: string, v: string) {
  const i = lines.findIndex((l) => keyRe(k).test(l));
  if (i >= 0) lines[i] = `${k}=${v}`;
  else {
    const c = lines.findIndex((l) => commentedRe(k).test(l));
    if (c >= 0) lines[c] = `${k}=${v}`;
    else lines.push(`${k}=${v}`);
  }
}
function save() {
  fs.writeFileSync(ENV, lines.join("\n"), { mode: 0o600 });
  fs.chmodSync(ENV, 0o600);
}

// ---------- prompts ----------

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
let muted = false;
const out = rl as unknown as { _writeToOutput: (s: string) => void; output: NodeJS.WriteStream };
const write = out._writeToOutput.bind(rl);
out._writeToOutput = (s: string) => (muted && !s.includes("\n") ? undefined : write(s));

// Lines are queued, so answers typed while a lookup is running aren't lost. After EOF every answer is "".
const queued: string[] = [];
let waiting: ((l: string) => void) | undefined;
let closed = false;
rl.on("line", (l) => (waiting ? (waiting(l), (waiting = undefined)) : queued.push(l)));
rl.on("close", () => {
  closed = true;
  waiting?.("");
  waiting = undefined;
});
function question(q: string): Promise<string> {
  process.stdout.write(q);
  if (queued.length) return Promise.resolve(queued.shift()!.trim());
  if (closed) return Promise.resolve("");
  return new Promise((res) => (waiting = (l) => res(l.trim())));
}
const mask = (v: string) => (v.length <= 8 ? "••••" : `${v.slice(0, 5)}…${v.slice(-3)}`);

/** Ask for a value; Enter keeps the current one (or the default). */
async function ask(k: string, label: string, opts: { secret?: boolean; def?: string; check?: (v: string) => string | null } = {}) {
  const cur = get(k) || opts.def || "";
  const shown = cur ? dim(` [${opts.secret ? mask(cur) : cur}]`) : "";
  for (;;) {
    muted = !!opts.secret;
    const a = await question(`  ${label}${shown}: `);
    if (muted) process.stdout.write("\n");
    muted = false;
    const v = a || cur;
    const err = v && opts.check ? opts.check(v) : null;
    if (err && !(closed && !queued.length)) {
      warn(err);
      continue;
    }
    if (v) set(k, v);
    return v;
  }
}
async function yes(q: string, def: boolean): Promise<boolean> {
  const a = (await question(`  ${q} ${dim(def ? "[Y/n]" : "[y/N]")} `)).toLowerCase();
  return a ? a.startsWith("y") : def;
}
async function pick<T>(label: string, items: T[], show: (t: T) => string, current?: (t: T) => boolean): Promise<T> {
  items.forEach((t, i) => console.log(`    ${i + 1}) ${show(t)}`));
  const curIdx = current ? items.findIndex(current) : -1;
  const def = curIdx >= 0 ? curIdx + 1 : 1;
  for (;;) {
    const a = await question(`  ${label} ${dim(`[${def}]`)}: `);
    const n = a ? Number(a) : def;
    if (Number.isInteger(n) && n >= 1 && n <= items.length) return items[n - 1];
    warn(`Pick a number from 1 to ${items.length}`);
  }
}

async function getJson<T>(url: string, headers: Record<string, string>): Promise<T> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 150)}`);
  return (await res.json()) as T;
}
const results = <T>(j: T[] | { results: T[] }) => (Array.isArray(j) ? j : j.results);

// ---------- sections ----------

async function flagsmithSection() {
  console.log(`\n${bold("1. Flagsmith")} ${dim("(required)")}`);
  console.log(dim("   Organisation settings → API Keys → create a key. It looks like ser.…"));
  const key = await ask("FLAGSMITH_API_KEY", "Organisation API key", { secret: true });
  if (!key) return warn("No API key: Halyard can't run without one. Re-run this later.");
  const api = (get("FLAGSMITH_API_URL") || "https://api.flagsmith.com").replace(/\/$/, "");
  const headers = { Authorization: `Api-Key ${key}`, Accept: "application/json" };

  type Project = { id: number; name: string };
  type Env = { id: number; name: string; api_key: string };
  let projectId = get("FLAGSMITH_PROJECT_ID");
  try {
    const projects = results(await getJson<Project[] | { results: Project[] }>(`${api}/api/v1/projects/`, headers));
    ok(`Key works (${projects.length} project${projects.length === 1 ? "" : "s"})`);
    if (projects.length === 0) return warn("No projects yet: create one in Flagsmith, then re-run.");
    const p = projects.length === 1 ? projects[0] : await pick("Project", projects, (p) => `${p.name} (#${p.id})`, (p) => String(p.id) === projectId);
    projectId = String(p.id);
    set("FLAGSMITH_PROJECT_ID", projectId);
    ok(`Project ${p.name} (#${p.id})`);

    const envs = results(await getJson<Env[] | { results: Env[] }>(`${api}/api/v1/environments/?project=${p.id}`, headers));
    if (envs.length === 0) return warn("This project has no environments yet.");
    // Halyard matches environment names case-insensitively, so "production" already means "Production".
    const cur = (get("FLAGSMITH_DEFAULT_ENV") || "production").toLowerCase();
    const e = await pick("Environment Halyard rolls out in", envs, (e) => e.name, (e) => e.name.toLowerCase() === cur);
    const changed = e.name.toLowerCase() !== cur;
    if (changed) {
      set("FLAGSMITH_DEFAULT_ENV", e.name);
      set("STORE_ENVIRONMENT", e.name);
    }
    if (changed || !get("STORE_FLAGSMITH_ENV_KEY")) set("STORE_FLAGSMITH_ENV_KEY", e.api_key);
    ok(`Environment ${e.name} (the sample store uses it too)`);
  } catch (e) {
    warn(`Couldn't list projects (${(e as Error).message}). Enter them by hand.`);
    await ask("FLAGSMITH_PROJECT_ID", "Project ID (number in the dashboard URL)", { check: (v) => (/^\d+$/.test(v) ? null : "Must be a number") });
    await ask("FLAGSMITH_DEFAULT_ENV", "Environment name", { def: "production" });
    set("STORE_ENVIRONMENT", get("FLAGSMITH_DEFAULT_ENV"));
    await ask("STORE_FLAGSMITH_ENV_KEY", "That environment's client-side key (for the sample store)");
  }
}

async function llmSection() {
  console.log(`\n${bold("2. LLM")} ${dim("(required: any OpenAI-compatible endpoint)")}`);
  const base = (await ask("LLM_BASE_URL", "Base URL", { def: "http://127.0.0.1:8080/v1" })).replace(/\/$/, "");
  const key = await ask("LLM_API_KEY", "API key (anything works for a local proxy)", { secret: true, def: "placeholder" });
  try {
    type Model = { id: string };
    const j = await getJson<{ data?: Model[] }>(`${base}/models`, { Authorization: `Bearer ${key}` });
    const models = j.data ?? [];
    if (models.length) {
      ok(`Endpoint reachable (${models.length} models)`);
      const ids = models.map((m) => m.id).sort();
      if (!get("LLM_MODEL") && ids.length <= 40) ids.forEach((id) => console.log(dim(`    ${id}`)));
      else console.log(dim(`    (see ${base}/models for the full list)`));
      await ask("LLM_MODEL", "Model (must support tool calling)", {
        check: (v) => (ids.includes(v) ? null : `${v} isn't one of the endpoint's models`),
      });
      return;
    }
  } catch (e) {
    warn(`Couldn't list models at ${base}/models (${(e as Error).message}). Is the proxy running?`);
  }
  await ask("LLM_MODEL", "Model name");
}

async function slackSection() {
  console.log(`\n${bold("3. Slack")} ${dim("(required)")}`);
  console.log(dim("   a) https://api.slack.com/apps → Create New App → From a manifest → paste slack-manifest.yml"));
  console.log(dim("   b) Basic Information → App-Level Tokens → generate one with connections:write (xapp-…)"));
  console.log(dim("   c) Install App → copy the Bot User OAuth Token (xoxb-…)"));
  console.log(dim("   d) In your channel: /invite @Halyard. Channel ID: channel name → About → bottom (C…)"));
  const bot = await ask("SLACK_BOT_TOKEN", "Bot token (xoxb-…)", { secret: true, check: (v) => (v.startsWith("xoxb-") ? null : "Should start with xoxb-") });
  await ask("SLACK_APP_TOKEN", "App-level token (xapp-…)", { secret: true, check: (v) => (v.startsWith("xapp-") ? null : "Should start with xapp-") });
  const ch = await ask("SLACK_CHANNEL_ID", "Channel ID", { check: (v) => (/^[CG][A-Z0-9]+$/.test(v) ? null : "Looks like C0123ABCD (the ID, not the #name)") });
  if (!bot) return;
  try {
    const res = (await (await fetch("https://slack.com/api/auth.test", { method: "POST", headers: { Authorization: `Bearer ${bot}` }, signal: AbortSignal.timeout(15_000) })).json()) as { ok: boolean; error?: string; team?: string; user?: string };
    if (!res.ok) return warn(`Slack rejected the bot token: ${res.error}`);
    ok(`Bot token works (@${res.user} in ${res.team})`);
    if (ch) {
      const info = (await (await fetch(`https://slack.com/api/conversations.info?channel=${encodeURIComponent(ch)}`, { headers: { Authorization: `Bearer ${bot}` }, signal: AbortSignal.timeout(15_000) })).json()) as { ok: boolean; error?: string; channel?: { name: string; is_member?: boolean } };
      if (info.ok) {
        if (info.channel?.is_member) ok(`Bot is in #${info.channel.name}`);
        else warn(`Bot isn't in #${info.channel?.name} yet: run /invite @Halyard there`);
      } else if (info.error !== "missing_scope") warn(`Couldn't check the channel: ${info.error}`);
    }
  } catch (e) {
    warn(`Couldn't reach Slack (${(e as Error).message})`);
  }
}

function gitRemoteRepo(): string {
  try {
    const url = execFileSync("git", ["-C", ROOT, "remote", "get-url", "origin"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return url.match(/github\.com[:/](.+?\/.+?)(\.git)?$/)?.[1] ?? "";
  } catch {
    return "";
  }
}

async function githubSection() {
  console.log(`\n${bold("4. GitHub")} ${dim("(optional: PR review and cleanup PRs)")}`);
  const has = !!(get("GITHUB_TOKEN") || get("GITHUB_APP_ID"));
  if (!(await yes("Set up GitHub?", has))) return;
  await ask("GITHUB_REPO", "Repository (owner/name)", { def: gitRemoteRepo(), check: (v) => (/^[\w.-]+\/[\w.-]+$/.test(v) ? null : "Use owner/name") });
  await ask("GITHUB_BASE_BRANCH", "Base branch", { def: "main" });
  const app = await yes("Use a GitHub App? (comments come from <app>[bot]; otherwise a personal token)", !!get("GITHUB_APP_ID") || !get("GITHUB_TOKEN"));
  if (app) {
    console.log(dim("   Settings → Developer settings → GitHub Apps → New. Permissions: Contents, Pull requests, Issues (read & write)."));
    console.log(dim("   Generate a private key, install the app on the repo."));
    await ask("GITHUB_APP_ID", "App ID", { check: (v) => (/^\d+$/.test(v) ? null : "Must be a number") });
    const keyPath = await ask("GITHUB_APP_PRIVATE_KEY_PATH", "Private key file (.pem, relative to the repo root)", { def: "github-app.pem" });
    const abs = path.resolve(ROOT, keyPath);
    if (fs.existsSync(abs)) ok(`Found ${keyPath}`);
    else warn(`${keyPath} doesn't exist yet: put the downloaded key there`);
  } else {
    console.log(dim("   Fine-grained token on the repo: Contents, Pull requests, Issues (read & write)."));
    await ask("GITHUB_TOKEN", "Token", { secret: true });
  }
}

/** Run a pnpm script with the terminal handed over (readline keeps it in raw mode otherwise). */
function run(script: string) {
  console.log(dim(`\n$ pnpm ${script}`));
  rl.pause();
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
  const status = spawnSync("pnpm", [script], { cwd: ROOT, stdio: "inherit" }).status;
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  rl.resume();
  return status === 0;
}

// ---------- main ----------

async function main() {
  if (!process.stdin.isTTY) {
    console.log("Not an interactive terminal: fill in .env by hand (see the comments in it), then run pnpm probe.");
    process.exit(0);
  }
  console.log(bold("\nHalyard setup") + dim("  (Enter keeps the value in brackets; re-run any time with: pnpm run configure)"));
  const sections = [flagsmithSection, llmSection, slackSection, githubSection];
  for (const s of sections) {
    await s();
    save();
  }
  ok(`Saved ${path.relative(process.cwd(), ENV) || ".env"} (readable only by you)`);

  if (await yes("\nRun the probe now (checks Flagsmith, the LLM and your code read-only)?", true)) {
    const fine = run("probe");
    if (!fine) warn("Some checks failed: fix the values above (pnpm run configure) and run pnpm probe again.");
  }
  if (await yes("Create the demo flags (new_checkout, holiday_banner, …) in Flagsmith?", false)) {
    run("seed");
  }
  rl.close();
  console.log(`\n${bold("Done.")} Start it with:\n  pnpm bot    ${dim("# Halyard")}\n  pnpm shop   ${dim("# sample store (optional)")}\n  pnpm sim    ${dim("# simulated traffic (optional)")}\n`);
}

main().catch((e) => {
  save();
  console.error(e);
  process.exit(1);
});
