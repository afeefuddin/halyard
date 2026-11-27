import { activity, approvals } from "../store/repo.js";
import { logger } from "../log.js";
import { actions, button, context, md, post, update, type Block } from "../slack/post.js";
import { APPROVAL_KINDS, type Approval, type ApprovalKind } from "../types.js";

const log = logger("approvals");

/**
 * The only way a risky change happens. The LLM (or plain code) can *request*
 * an approval; the stored payload is executed by plain code after a human
 * clicks Approve. Nothing here asks the LLM what to do.
 */
export type Executor = (payload: Record<string, unknown>, ctx: { approval: Approval; approvedBy: string }) => Promise<string>;

const executors = new Map<ApprovalKind, Executor>();
export function registerExecutor(kind: ApprovalKind, fn: Executor) {
  executors.set(kind, fn);
}

/** Kinds that can be requested but have nothing to run them. Checked at startup so a missing registration fails loudly. */
export function missingExecutors(): ApprovalKind[] {
  return APPROVAL_KINDS.filter((k) => !executors.has(k));
}

/** Kinds whose executor doesn't post its own message: confirm in the card's thread so the person sees it finished. */
const ACK_KINDS = new Set<ApprovalKind>(["archive_flag", "unarchive_flag", "flagsmith_call"]);

/** A new thread message (not just a card edit) so the result notifies the people in the thread. */
async function ack(a: Approval, text: string) {
  if (!a.slack_channel) return;
  await post(text, { channel: a.slack_channel, thread_ts: a.thread_ts ?? a.slack_ts }).catch((e) => log.warn(`ack #${a.id} failed`, e));
}

const KIND_LABEL: Record<ApprovalKind, string> = {
  start_rollout: "Start rollout",
  advance_stage: "Next rollout stage",
  open_cleanup_pr: "Open cleanup PR",
  archive_flag: "Archive flag in Flagsmith",
  unarchive_flag: "Restore flag in Flagsmith",
  adopt_change: "Adopt change made outside the plan",
  flagsmith_call: "Flagsmith change",
};

export interface RequestOpts {
  kind: ApprovalKind;
  payload: Record<string, unknown>;
  summary: string;
  requestedBy: string;
  details?: Block[];
  threadTs?: string | null;
  channel?: string | null;
  approveLabel?: string;
  rejectLabel?: string;
  editable?: boolean;
  extraButtons?: Block[];
}

export function cardBlocks(a: Approval, opts: Pick<RequestOpts, "details" | "approveLabel" | "rejectLabel" | "editable" | "extraButtons"> = {}): Block[] {
  const buttons = [
    button(opts.approveLabel ?? "Approve", "approval_approve", String(a.id), "primary"),
    ...(opts.editable ? [button("Edit", "approval_edit", String(a.id))] : []),
    ...(opts.extraButtons ?? []),
    button(opts.rejectLabel ?? "Reject", "approval_reject", String(a.id), "danger"),
  ];
  return [
    md(`:raised_hand: *${KIND_LABEL[a.kind]}* · needs approval\n${a.summary}`),
    ...(opts.details ?? []),
    actions(...buttons),
    context(`Requested by ${a.requested_by} · approval #${a.id} · anyone in this channel can decide`),
  ];
}

/** A button click is only trusted for the approval whose card it came from (guards against stale cards after a DB restore). */
export function clickMatchesCard(a: Approval | undefined, container: { message_ts?: string; channel_id?: string } | undefined): boolean {
  return !!a && !!a.slack_ts && container?.message_ts === a.slack_ts && (!a.slack_channel || container?.channel_id === a.slack_channel);
}

export async function requestApproval(opts: RequestOpts): Promise<Approval> {
  const a = approvals.create({
    kind: opts.kind,
    payload: opts.payload,
    summary: opts.summary,
    requestedBy: opts.requestedBy,
    threadTs: opts.threadTs,
  });
  let posted;
  try {
    posted = await post(`${KIND_LABEL[a.kind]}: ${opts.summary}`, { blocks: cardBlocks(a, opts), thread_ts: opts.threadTs, channel: opts.channel });
  } catch (e) {
    // No card means nobody can click it: don't leave a pending row that blocks a retry.
    approvals.decide(a.id, "cancelled", "halyard");
    approvals.finish(a.id, "failed", `could not post card: ${(e as Error).message}`);
    throw e;
  }
  if (posted) approvals.setMessage(a.id, posted.channel, posted.ts);
  activity.log({ actor: "halyard", action: "approval_requested", target: String(opts.payload.flag ?? ""), summary: `${KIND_LABEL[a.kind]}: ${opts.summary}`, evidence: { approvalId: a.id } });
  log.info(`requested #${a.id} ${a.kind}`);
  return approvals.get(a.id)!;
}

/** Card updates are cosmetic: a Slack error must never stop (or skip) the decided action. */
async function updateCard(a: Approval, text: string, blocks: Block[]) {
  await update(a.slack_channel, a.slack_ts, text, blocks).catch((e) => log.warn(`card #${a.id} update failed`, e));
}

function decidedBlocks(a: Approval, line: string): Block[] {
  return [md(`*${KIND_LABEL[a.kind]}*\n${a.summary}`), context(line)];
}

export async function decide(id: number, decision: "approved" | "rejected", user: string): Promise<{ ok: boolean; message: string }> {
  const a = approvals.get(id);
  if (!a) return { ok: false, message: `Approval #${id} not found` };
  if (!approvals.decide(id, decision, user)) return { ok: false, message: `Approval #${id} was already ${a.status}` };

  if (decision === "rejected") {
    await updateCard(a, `Rejected by ${user}`, decidedBlocks(a, `:x: Rejected by <@${user}>`));
    activity.log({ actor: user, action: "approval_rejected", target: String(a.payload.flag ?? ""), summary: `${KIND_LABEL[a.kind]} rejected`, approvalId: id, approvedBy: user });
    const onReject = rejectHooks.get(a.kind);
    if (onReject) {
      try {
        await onReject(a.payload, { approval: a, approvedBy: user });
      } catch (e) {
        // Some rejections do work (Hold pauses, Revert changes Flagsmith): a failure must be visible, not just logged.
        const msg = (e as Error).message;
        log.error(`#${id} ${a.kind} reject action failed`, e);
        approvals.finish(id, "failed", msg);
        await updateCard(a, `Failed: ${msg}`, decidedBlocks(a, `:warning: <@${user}> chose "${a.kind === "adopt_change" ? "Revert" : "Reject"}", but it failed: ${msg}`));
        return { ok: false, message: msg };
      }
    }
    return { ok: true, message: "Rejected" };
  }

  await updateCard(a, `Approved by ${user}, running…`, decidedBlocks(a, `:hourglass_flowing_sand: Approved by <@${user}>, running…`));
  const exec = executors.get(a.kind);
  if (!exec) {
    approvals.finish(id, "failed", "no executor");
    return { ok: false, message: `No executor for ${a.kind}` };
  }
  try {
    const result = await exec(a.payload, { approval: a, approvedBy: user });
    approvals.finish(id, "done", result);
    activity.log({ actor: "halyard", action: a.kind, target: String(a.payload.flag ?? ""), summary: result, approvalId: id, approvedBy: user, evidence: a.payload });
    await updateCard(a, result, decidedBlocks(a, `:white_check_mark: Approved by <@${user}> · ${result}`));
    if (ACK_KINDS.has(a.kind)) await ack(a, `:white_check_mark: Done: ${result}.`);
    return { ok: true, message: result };
  } catch (e) {
    const msg = (e as Error).message;
    log.error(`#${id} ${a.kind} failed`, e);
    approvals.finish(id, "failed", msg);
    await updateCard(a, `Failed: ${msg}`, decidedBlocks(a, `:warning: Approved by <@${user}>, but it failed: ${msg}`));
    await ack(a, `:warning: *${KIND_LABEL[a.kind]}* failed: ${msg}`);
    return { ok: false, message: msg };
  }
}

const rejectHooks = new Map<ApprovalKind, Executor>();
export function onReject(kind: ApprovalKind, fn: Executor) {
  rejectHooks.set(kind, fn);
}

/** Cancel a pending approval because it no longer applies (e.g. rollout rolled back). */
export async function cancelApproval(a: Approval, reason: string) {
  if (!approvals.decide(a.id, "cancelled", "halyard")) return;
  await updateCard(a, `Cancelled: ${reason}`, decidedBlocks(a, `:no_entry_sign: No longer needed: ${reason}`));
}

export { KIND_LABEL };
