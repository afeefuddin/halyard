import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { config, enabled } from "../config.js";
import { logger } from "../log.js";
import { findReferences, readFileSafe } from "../code/refs.js";
import { completeJson } from "../agent/llm.js";
import { activity, decisions } from "../store/repo.js";
import { onReject, registerExecutor } from "../approvals/core.js";
import { planPath } from "../runner/plans.js";
import { post } from "../slack/post.js";
import { gh, repo, trackCleanupPr } from "./review.js";
import { commitIdentity, githubToken, scrub } from "./auth.js";

const exec = promisify(execFile);
const log = logger("cleanup");

async function git(cwd: string, ...args: string[]) {
  try {
    const { stdout } = await exec("git", args, { cwd, maxBuffer: 10 * 1024 * 1024 });
    return stdout.trim();
  } catch (e) {
    // never leak the token (it's in the remote URL) into logs or Slack
    throw new Error(scrub(String((e as Error).message)));
  }
}

async function hasCodex(): Promise<boolean> {
  try {
    await exec(config.codexCmd, ["--version"]);
    return true;
  } catch {
    return false;
  }
}

const instructions = (flag: string, keep: "on" | "off") => `Remove the feature flag "${flag}" from this code.
- Every check of "${flag}" (isFeatureEnabled, getFeatureValue, hasFeature, etc.) must go.
- Keep the code path that runs when the flag is ${keep.toUpperCase()}; delete the other branch entirely.
- Remove variables, imports, helpers and tests that only existed for the removed branch.
- Don't change anything unrelated. Keep formatting and style as they are.`;

const CODEX_TIMEOUT_MS = Number(process.env.CODEX_TIMEOUT_MS ?? 4 * 60e3);

/** Edit files with Codex CLI (preferred) or, if it isn't installed, with the Halyard LLM file by file. */
async function editFiles(dir: string, flag: string, keep: "on" | "off", files: string[]): Promise<string> {
  const engine = config.cleanupEngine === "auto" ? ((await hasCodex()) ? "codex" : "llm") : config.cleanupEngine;
  if (engine === "codex") {
    log.info(`running codex in ${dir}`);
    try {
      const run = exec(
        config.codexCmd,
        ["exec", "--sandbox", "workspace-write", "--skip-git-repo-check", "--cd", dir, `${instructions(flag, keep)}\nFiles that mention it: ${files.join(", ")}`],
        { cwd: dir, timeout: CODEX_TIMEOUT_MS, maxBuffer: 20 * 1024 * 1024 },
      );
      run.child.stdin?.end(); // codex exec also reads stdin; an open pipe makes it wait forever
      await run;
      if (await git(dir, "status", "--porcelain")) return "codex";
      log.warn("codex made no changes; falling back to the LLM");
    } catch (e) {
      if (config.cleanupEngine === "codex") throw e;
      log.warn(`codex failed (${scrub(String((e as Error).message)).slice(0, 200)}); falling back to the LLM`);
    }
  }
  if (!enabled("llm")) throw new Error("Neither Codex CLI nor the LLM is available to edit code");
  for (const rel of files) {
    const original = readFileSafe(rel, 200_000);
    if (original === null) continue;
    const out = await completeJson<{ content: string; changed: boolean }>(
      `You are a careful code editor. ${instructions(flag, keep)}\nReturn {"changed": boolean, "content": "<the full new file>"}.`,
      `File: ${rel}\n\n${original}`,
    );
    if (out.changed && typeof out.content === "string" && out.content.trim()) fs.writeFileSync(path.join(dir, rel), out.content);
  }
  return "llm";
}

export async function openCleanupPr(flag: string, keep: "on" | "off", approvedBy: string, ownerHint?: string | null): Promise<string> {
  const refs = await findReferences(flag);
  const files = [...new Set(refs.map((r) => r.file))];
  const plan = planPath(flag);
  const planExists = fs.existsSync(path.join(config.repoDir, plan));
  if (!files.length && !planExists) {
    decisions.set(flag, "approved", approvedBy, { reason: "no code references" });
    return `No code references to ${flag} found, nothing to clean up in code`;
  }
  if (!enabled("github")) throw new Error("GitHub is not configured (GITHUB_APP_ID + github-app.pem, or GITHUB_TOKEN; and GITHUB_REPO)");

  const branch = `halyard/cleanup-${flag.replace(/[^A-Za-z0-9_-]/g, "-")}-${Date.now().toString(36)}`;
  const base = config.github.baseBranch;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "halyard-cleanup-"));
  const remote = `https://x-access-token:${await githubToken()}@github.com/${config.github.repo}.git`;
  try {
    await git(config.repoDir, "fetch", remote, base);
    await git(config.repoDir, "worktree", "add", "-b", branch, dir, "FETCH_HEAD");
    const engine = await editFiles(dir, flag, keep, files);
    const planInWorktree = path.join(dir, plan);
    if (fs.existsSync(planInWorktree)) fs.rmSync(planInWorktree);
    await git(dir, "add", "-A");
    const status = await git(dir, "status", "--porcelain");
    if (!status) throw new Error("The edit produced no changes");
    const who = await commitIdentity();
    await git(dir, "-c", `user.name=${who.name}`, "-c", `user.email=${who.email}`, "commit", "-m", `chore: remove ${flag} flag (keep ${keep} path)`);
    await git(dir, "push", remote, `HEAD:refs/heads/${branch}`);

    const diffstat = await git(dir, "diff", "--stat", "HEAD~1");
    const { data: pr } = await gh().pulls.create({
      ...repo(),
      head: branch,
      base,
      title: `Remove ${flag} flag`,
      body: [
        `Halyard cleanup for \`${flag}\`, approved in Slack by ${approvedBy}.`,
        ``,
        `- Kept the **${keep}** code path and removed the other branch`,
        `- Removed the rollout plan \`${plan}\` (if it existed)`,
        `- Edited by: ${engine === "codex" ? "Codex CLI" : "Halyard LLM"}`,
        ``,
        "```",
        diffstat,
        "```",
        `After this merges, Halyard will offer to archive the flag in Flagsmith. Halyard never merges PRs.`,
      ].join("\n"),
    });
    const assignee = process.env.GITHUB_DEFAULT_ASSIGNEE || (ownerHint && /^[A-Za-z0-9-]+$/.test(ownerHint.replace(/^@/, "")) ? ownerHint.replace(/^@/, "") : "");
    if (assignee) await gh().issues.addAssignees({ ...repo(), issue_number: pr.number, assignees: [assignee] }).catch(() => {});
    trackCleanupPr(pr.number, flag);
    decisions.set(flag, "approved", approvedBy, { reason: `cleanup PR #${pr.number}` });
    activity.log({ actor: "halyard", action: "cleanup_pr_opened", target: flag, summary: `Opened cleanup PR #${pr.number} for ${flag}`, approvedBy, evidence: { url: pr.html_url, files } });
    await post(`:broom: Cleanup PR for *${flag}* is ready: <${pr.html_url}|#${pr.number} ${pr.title}>`);
    return `Opened PR #${pr.number}: ${pr.html_url}`;
  } finally {
    await git(config.repoDir, "worktree", "remove", "--force", dir).catch(() => fs.rmSync(dir, { recursive: true, force: true }));
  }
}

export function registerCleanupExecutors() {
  registerExecutor("open_cleanup_pr", async (payload, { approvedBy }) =>
    openCleanupPr(String(payload.flag), (payload.keep as "on" | "off") ?? "on", approvedBy, payload.owner as string | null),
  );
  onReject("open_cleanup_pr", async (payload, { approvedBy }) => {
    decisions.set(String(payload.flag), "declined", approvedBy, { reason: "kept from cleanup card" });
    return "kept";
  });
}
