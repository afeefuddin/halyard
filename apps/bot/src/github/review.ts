import { Octokit } from "@octokit/rest";
import { config } from "../config.js";
import { githubToken } from "./auth.js";
import { logger } from "../log.js";
import { activity, prReviews } from "../store/repo.js";
import { kvGet, kvSet } from "../store/db.js";
import { narrate } from "../agent/narrate.js";
import { requestApproval } from "../approvals/core.js";
import { post } from "../slack/post.js";
import { scoreDiff, suggestFlagName, type DiffFile } from "./score.js";

const log = logger("github");

let kit: Octokit | undefined;
export function gh(): Octokit {
  if (!kit) {
    kit = new Octokit({ userAgent: "halyard-bot" });
    // Fresh credentials per request: GitHub App tokens expire hourly.
    kit.hook.before("request", async (o) => {
      o.headers.authorization = `token ${await githubToken()}`;
    });
  }
  return kit;
}
export function repo() {
  const [owner, name] = config.github.repo.split("/");
  return { owner, repo: name };
}

const MARKER = "<!-- halyard-review -->";

function templateComment(score: number, reasons: string[], files: string[], flag: string) {
  return [
    `### :triangular_flag_on_post: Halyard: this change looks risky to ship without a flag`,
    `**Risk score:** ${score}/100 (${reasons.join(", ")})`,
    ``,
    `**Risky files:** ${files.map((f) => `\`${f}\``).join(", ")}`,
    ``,
    `**Suggestion:** wrap the new behaviour in a flag such as \`${flag}\` and roll it out gradually (5% → 25% → 50% → 100%) with \`/rollout ${flag}\` in Slack.`,
    "```ts",
    `if (await flags.isFeatureEnabled("${flag}")) {`,
    `  // new behaviour`,
    `} else {`,
    `  // current behaviour`,
    `}`,
    "```",
  ].join("\n");
}

async function reviewPr(pr: { number: number; title: string; head: { sha: string; ref: string }; user: { login: string } | null; body?: string | null }) {
  const existing = prReviews.get(pr.number);
  if (existing?.head_sha === pr.head.sha) return;
  if (pr.head.ref.startsWith("halyard/")) return; // our own cleanup PRs

  const files = (await gh().paginate(gh().pulls.listFiles, { ...repo(), pull_number: pr.number, per_page: 100 })) as DiffFile[];
  const s = scoreDiff(files, prReviews.weights());
  log.info(`PR #${pr.number} score ${s.score} (${s.reasons.join(", ") || "nothing risky"})`);

  let commentId: number | null = null;
  const shouldComment = s.score >= config.review.threshold && !existing?.commented;
  if (shouldComment) {
    const flag = suggestFlagName(s.riskyFiles);
    const body =
      (await narrate("pr_review", {
        title: pr.title,
        description: pr.body?.slice(0, 1000),
        score: s.score,
        reasons: s.reasons,
        suggestedFlag: flag,
        files: files
          .filter((f) => s.riskyFiles.includes(f.filename))
          .map((f) => ({ file: f.filename, patch: f.patch?.slice(0, 3000) })),
      })) ?? templateComment(s.score, s.reasons, s.riskyFiles, flag);
    const res = await gh().issues.createComment({
      ...repo(),
      issue_number: pr.number,
      body: `${MARKER}\n${body}\n\n<sub>Risk ${s.score}/100 · React 👍/👎 or reply "not needed" to tune future reviews.</sub>`,
    });
    commentId = res.data.id;
    activity.log({ actor: "halyard", action: "pr_review_comment", target: `PR #${pr.number}`, summary: `Commented on PR #${pr.number} (risk ${s.score}): ${s.reasons.join(", ")}` });
    await post(`:mag: Flagged PR <${res.data.html_url}|#${pr.number} ${pr.title}> as risky (${s.score}/100): ${s.reasons.join(", ")}.`);
  }
  prReviews.upsert({
    pr_number: pr.number,
    head_sha: pr.head.sha,
    score: s.score,
    categories_json: JSON.stringify(s.categories),
    commented: shouldComment ? 1 : 0,
    comment_id: commentId,
  });
}

/** 👍 / 👎 / "not needed" on our comments adjusts category weights. */
async function collectFeedback() {
  for (const r of prReviews.withComments()) {
    const cats = JSON.parse(r.categories_json ?? "[]") as string[];
    const reactions = await gh().reactions.listForIssueComment({ ...repo(), comment_id: r.comment_id!, per_page: 100 });
    const up = reactions.data.filter((x) => x.content === "+1").length;
    const down = reactions.data.filter((x) => x.content === "-1").length;
    const comments = await gh().issues.listComments({ ...repo(), issue_number: r.pr_number, per_page: 100 });
    const notNeeded = comments.data.some((c) => c.id !== r.comment_id && /not needed|no flag needed|false positive/i.test(c.body ?? ""));
    let fb: string | null = null;
    if (down > up || notNeeded) fb = notNeeded ? "not_needed" : "down";
    else if (up > down) fb = "up";
    if (!fb) continue;
    for (const c of cats) prReviews.adjust(c, fb === "up" ? 2 : -5);
    prReviews.setFeedback(r.pr_number, fb);
    activity.log({ actor: "halyard", action: "review_feedback", target: `PR #${r.pr_number}`, summary: `Feedback "${fb}" on PR #${r.pr_number}; adjusted ${cats.join(", ")}` });
  }
}

/** Cleanup PRs we opened: when merged, offer to archive the flag. */
async function followCleanupPrs() {
  const tracked = JSON.parse(kvGet("cleanup_prs") ?? "{}") as Record<string, string>;
  for (const [num, flag] of Object.entries(tracked)) {
    const { data } = await gh().pulls.get({ ...repo(), pull_number: Number(num) });
    if (data.state !== "closed") continue;
    delete tracked[num];
    if (data.merged) {
      await requestApproval({
        kind: "archive_flag",
        payload: { flag },
        summary: `Cleanup PR <${data.html_url}|#${num}> for *${flag}* was merged. Archive *${flag}* in Flagsmith?`,
        requestedBy: "halyard",
        approveLabel: "Archive flag",
        rejectLabel: "Not now",
      });
    }
  }
  kvSet("cleanup_prs", JSON.stringify(tracked));
}

export function trackCleanupPr(num: number, flag: string) {
  const tracked = JSON.parse(kvGet("cleanup_prs") ?? "{}") as Record<string, string>;
  tracked[String(num)] = flag;
  kvSet("cleanup_prs", JSON.stringify(tracked));
}

let polling = false;
export async function pollGithub() {
  if (polling) return;
  polling = true;
  try {
    const { data: prs } = await gh().pulls.list({ ...repo(), state: "open", per_page: 30, sort: "updated", direction: "desc" });
    for (const pr of prs) await reviewPr(pr).catch((e) => log.error(`review PR #${pr.number} failed`, e));
    await collectFeedback().catch((e) => log.warn("feedback poll failed", e));
    await followCleanupPrs().catch((e) => log.warn("cleanup PR poll failed", e));
  } finally {
    polling = false;
  }
}
