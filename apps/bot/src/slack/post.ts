import type { App } from "@slack/bolt";
import { config } from "../config.js";

type WebClient = App["client"];
import { logger } from "../log.js";

const log = logger("slack");

export type Block = Record<string, unknown>;

let web: WebClient | undefined;
export function setSlackClient(c: WebClient) {
  web = c;
}

/** Hard upper bound on any Slack call, whatever the client's retry policy does. */
const SLACK_TIMEOUT_MS = Number(process.env.SLACK_TIMEOUT_MS ?? 20_000);
function bounded<T>(p: Promise<T>, what: string): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      t = setTimeout(() => reject(new Error(`Slack ${what} timed out after ${SLACK_TIMEOUT_MS}ms`)), SLACK_TIMEOUT_MS);
    }),
  ]).finally(() => clearTimeout(t));
}

export interface Posted {
  channel: string;
  ts: string;
}

/** Post to the Halyard channel (or a thread). Falls back to the console when Slack isn't configured. */
export async function post(text: string, opts: { blocks?: Block[]; thread_ts?: string | null; channel?: string | null } = {}): Promise<Posted | null> {
  const channel = opts.channel || config.slack.channelId;
  if (!web || !channel) {
    log.info(`(no slack) ${text}`);
    return null;
  }
  const res = await bounded(
    web.chat.postMessage({ channel, text, blocks: opts.blocks as never, thread_ts: opts.thread_ts ?? undefined, unfurl_links: false }),
    "postMessage",
  );
  return { channel: res.channel as string, ts: res.ts as string };
}

export async function update(channel: string | null | undefined, ts: string | null | undefined, text: string, blocks?: Block[]) {
  if (!web || !channel || !ts) {
    log.info(`(no slack update) ${text}`);
    return;
  }
  await bounded(web.chat.update({ channel, ts, text, blocks: blocks as never }), "update");
}

let reactionWarned = false;
/** Best-effort emoji reaction (👀 when a message arrives). Never throws: it's only a hint to the user. */
export async function react(channel: string | null | undefined, ts: string | null | undefined, name: string, remove = false) {
  if (!web || !channel || !ts) return;
  try {
    const args = { channel, timestamp: ts, name };
    await (remove ? web.reactions.remove(args) : web.reactions.add(args));
  } catch (e) {
    const msg = (e as Error).message;
    // A missing scope fails every time: say so once, loudly enough to notice.
    if (/missing_scope|not_allowed_token_type/.test(msg) && !reactionWarned) {
      reactionWarned = true;
      log.warn(`can't add reactions (${msg}): add the reactions:write scope to the Slack app and reinstall it`);
    } else log.debug(`reaction ${name} failed: ${msg}`);
  }
}

export async function openModal(triggerId: string, view: Record<string, unknown>) {
  if (!web) throw new Error("Slack not configured");
  await web.views.open({ trigger_id: triggerId, view: view as never });
}

// ---------- block helpers ----------
export const md = (text: string): Block => ({ type: "section", text: { type: "mrkdwn", text: text.slice(0, 2900) } });
export const context = (text: string): Block => ({ type: "context", elements: [{ type: "mrkdwn", text: text.slice(0, 2900) }] });
/**
 * Models write Markdown; Slack reads mrkdwn. Convert the parts that differ (bold, links, headings),
 * leaving code blocks and inline code alone.
 */
export function toMrkdwn(text: string): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/)
    .map((part, i) =>
      i % 2
        ? part
        : part
            .replace(/\*\*(.+?)\*\*/g, "*$1*")
            .replace(/__(.+?)__/g, "*$1*")
            .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>")
            .replace(/^#{1,6}\s+(.+)$/gm, "*$1*"),
    )
    .join("");
}

/** Text shown exactly as written: no mrkdwn formatting, links or mentions (for wording that came from the model). */
export const plainContext = (text: string): Block => ({ type: "context", elements: [{ type: "plain_text", text: text.slice(0, 2900), emoji: true }] });
/** A Flagsmith name inside mrkdwn, shown verbatim (underscores and all) and unable to format the text around it. */
export const slackName = (s: unknown) => "`" + String(s ?? "").replace(/[`\n\r]/g, "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").slice(0, 80) + "`";
export const divider = (): Block => ({ type: "divider" });
export function button(text: string, actionId: string, value: string, style?: "primary" | "danger"): Block {
  return { type: "button", text: { type: "plain_text", text }, action_id: actionId, value, ...(style ? { style } : {}) };
}
export const actions = (...buttons: Block[]): Block => ({ type: "actions", elements: buttons });
export const code = (s: string) => "```" + s.replace(/```/g, "ˋˋˋ").slice(0, 2800) + "```";
