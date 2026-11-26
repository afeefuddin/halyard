import { enabled } from "../config.js";
import { logger } from "../log.js";
import { complete } from "./llm.js";

const log = logger("narrate");

const STYLE = `You are Halyard, an AI release manager for Flagsmith, writing a Slack message.
Write for busy engineers: short, plain words, Slack mrkdwn (*bold*, bullet lists with •).
State facts from the data only. Never invent numbers, people or causes. If the cause is unknown, say so.
No preamble, no sign-off, at most 8 lines.`;

const PROMPTS: Record<string, string> = {
  rollback:
    "Write a short incident summary of this automatic rollback: what crossed the limit and when, the stage it was at, what changed just before (from recentChanges and rolloutHistory), and a suggested next step.",
  checkin:
    "These are findings from a routine check of all flags. Write one short message that lists only what needs attention, most urgent first. If a finding has an action, say what the buttons will do.",
  daily: "Write a short morning summary for the daily flag cleanup and drift scan. Mention counts, then the most important items.",
  pr_review:
    "Write a GitHub PR comment (GitHub markdown, not Slack). Explain why this change is risky, name the risky files/lines, suggest a flag name and a rollout strategy, and show a minimal code snippet wrapping the change in a Flagsmith flag check. Keep it under 25 lines.",
};

/** LLM-written summary. Returns null (never throws) if the LLM is unavailable, so callers can post plain facts instead. */
export async function narrate(kind: keyof typeof PROMPTS | string, facts: unknown): Promise<string | null> {
  if (!enabled("llm")) return null;
  try {
    const msg = await complete([
      { role: "system", content: STYLE + (kind === "pr_review" ? "\nThis one is for GitHub, so use GitHub markdown." : "") },
      { role: "user", content: `${PROMPTS[kind] ?? "Summarise this."}\n\nData:\n${JSON.stringify(facts, null, 2).slice(0, 12_000)}` },
    ]);
    return msg.content?.trim() || null;
  } catch (e) {
    log.warn(`narrate(${kind}) failed`, e);
    return null;
  }
}
