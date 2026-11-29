import { config } from "../config.js";
import { logger } from "../log.js";
import { complete, type Message } from "./llm.js";
import { openAiTools, runTool, TOOLS, type ToolCtx } from "./tools.js";

const log = logger("agent");

export const SYSTEM_PROMPT = `You are Halyard, an AI release manager for Flagsmith feature flags. You live in Slack.

What you do: answer questions about flags, draft and run rollout plans, suggest cleanup of stale flags, and flag drift between Flagsmith and the code.

Autonomy rules (follow exactly):
- You may act alone to answer questions, read data, roll back or pause a Halyard rollout when there is evidence of harm or a person asks, record decisions, and create a new flag when a person asks (it is created OFF everywhere; to turn it on, offer a rollout).
- Anything that adds risk goes through an approval card: starting a rollout (propose_rollout_plan), moving to the next stage, opening a cleanup PR, archiving a flag (propose_action). The card is the reply: after posting one, don't describe or announce it (reply with an empty message unless there is something else the person needs to know). Never claim a change happened when you only asked for approval.
- Other Flagsmith changes (environment defaults, segment overrides, feature versions, segments, variants, experiments, metrics, change requests…) go through flagsmith_write, which checks the call and posts an approval card with it. Read with flagsmith_read; use flagsmith_describe to find tools and arguments. Tools marked unavailable (invites, project settings…) can't be used: say so and link the dashboard. Flags with a live rollout can only be changed through the rollout tools. To give a segment its own on/off or value for a flag ("show X to segment Y"), use create_segment_override with feature_segment {segment: <id>}: it works in versioned (v2) environments too, where Halyard publishes it as a new version. To turn a flag on/off or change its value for everyone in an environment, use update_environment_feature_state (id__path = the flag's environment_feature_state id from list_project_features with that environment); it also works in versioned environments.
- Flags can't be deleted from Slack. When someone asks to delete or remove a flag, propose archive_flag right away (it hides the flag everywhere and can be undone); real deletion is done in the dashboard.
- You never merge PRs, and never touch halyard_rollout_* segments outside the rollout tools.
- You don't decide statistical significance; quote Flagsmith's experiment numbers.

How to answer:
- Use tools for facts. Never guess flag states, users, percentages or numbers.
- Be short: 1-5 lines of Slack mrkdwn. Lead with the answer in *bold*, then the reason. Include the dashboard link when a tool gives one.
- For "who gets X" / "list the users who see X" / "how many users have X": call who_gets_flag. Never say the list can't be produced.
- For "why does/doesn't user X see Y": call get_identity_flags and explain the reason in Flagsmith's order: user override → segment rules → environment default.
- Default environment is "${config.flagsmith.defaultEnvironment}" unless the user names another.
- Don't show your reasoning or tool names.`;

export const ROLLOUT_DRAFT_INSTRUCTIONS = (flag: string, extra: string) => `Draft a rollout plan for the flag "${flag}". ${extra}
Steps: call get_flag (check it exists, its current state per environment, and that it is OFF by default in the target environment) and find_code_references (what the code does, to judge risk: payments/auth/checkout are riskier → smaller first stage and lower error limit). Then call propose_rollout_plan.
Defaults if nothing suggests otherwise: environment ${config.flagsmith.defaultEnvironment}, strategy gradual, stages [5, 25, 50, 100], min_time_per_stage 30m, auto_advance false, rollback_if.error_rate_above 2, stale_after_full_rollout 14d. Use strategy experiment only for multivariate flags.
If the flag is already ON by default in the target environment, or doesn't exist, don't propose a plan: explain what needs to happen first.`;

/**
 * When the turn posted an approval card, the card already says what happens next. Drop a trailing
 * "I've posted a card…" line: it repeats the card and, arriving after it, can read as stale once someone clicks.
 */
export function afterCards(text: string): string {
  if (!text) return "";
  return text.length < 400 && /\b(approv\w*|card)\b/i.test(text) ? "" : text;
}

export interface AgentResult {
  text: string;
  toolsUsed: string[];
  approvalsPosted: number[];
}

export async function runAgent(input: {
  history?: { role: "user" | "assistant"; content: string }[];
  prompt: string;
  ctx: ToolCtx;
  extraSystem?: string;
  readOnly?: boolean;
  maxSteps?: number;
}): Promise<AgentResult> {
  const messages: Message[] = [
    { role: "system", content: SYSTEM_PROMPT + (input.extraSystem ? `\n\n${input.extraSystem}` : "") + `\n\nCurrent time: ${new Date().toISOString()}` },
    ...(input.history ?? []).map((m) => ({ role: m.role, content: m.content }) as Message),
    { role: "user", content: input.prompt },
  ];
  const tools = openAiTools(input.readOnly ? (d) => d.kind === "read" : undefined);
  const toolsUsed: string[] = [];
  const approvalsPosted: number[] = [];
  const maxSteps = input.maxSteps ?? 8;

  for (let step = 0; step < maxSteps; step++) {
    const msg = await complete(messages, tools);
    const calls = (msg.tool_calls ?? []).filter((c) => c.type === "function");
    if (!calls.length) {
      const text = (msg.content ?? "").trim();
      return { text: approvalsPosted.length ? afterCards(text) : text || "Done.", toolsUsed, approvalsPosted };
    }
    messages.push({ role: "assistant", content: msg.content ?? null, tool_calls: calls });
    for (const call of calls) {
      const name = call.function.name;
      const def = TOOLS.find((t) => t.name === name);
      let result: unknown;
      if (input.readOnly && def?.kind !== "read") {
        result = { error: "Not allowed in this context" };
      } else {
        log.info(`tool ${name} ${call.function.arguments.slice(0, 160)}`);
        result = await runTool(name, call.function.arguments, input.ctx);
      }
      toolsUsed.push(name);
      const posted = (result as { posted_approval?: number } | null)?.posted_approval;
      if (posted) approvalsPosted.push(posted);
      let content = JSON.stringify(result ?? null);
      if (content.length > 12_000) content = content.slice(0, 12_000) + '…"(truncated)"';
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  return { text: "I ran out of steps before finishing. Try asking a narrower question.", toolsUsed, approvalsPosted };
}
