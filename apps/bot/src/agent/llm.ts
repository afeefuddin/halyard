import OpenAI from "openai";
import type { ChatCompletionMessageParam, ChatCompletionTool } from "openai/resources/chat/completions";
import { config, enabled } from "../config.js";
import { logger } from "../log.js";

const log = logger("llm");

let client: OpenAI | undefined;
function llm(): OpenAI {
  if (!enabled("llm")) throw new Error("LLM is not configured (set LLM_BASE_URL and LLM_MODEL)");
  client ??= new OpenAI({ baseURL: config.llm.baseUrl, apiKey: config.llm.apiKey || "placeholder", timeout: 120_000, maxRetries: 2 });
  return client;
}

export type Message = ChatCompletionMessageParam;
export type Tool = ChatCompletionTool;

/** Overloaded, rate-limited, down or unreachable: another model may still work. Bad requests (4xx) won't. */
export function isUnavailable(e: unknown): boolean {
  if (e instanceof OpenAI.APIConnectionError) return true;
  const status = (e as { status?: number })?.status;
  return status === 429 || status === 408 || (typeof status === "number" && status >= 500);
}

/** A model that just failed as unavailable is skipped for a while, so every message doesn't wait on it first. */
const COOLDOWN_MS = 60_000;
const downUntil = new Map<string, number>();

export async function complete(messages: Message[], tools?: Tool[]) {
  const models = [config.llm.model, ...config.llm.fallbackModels];
  const usable = models.filter((m) => (downUntil.get(m) ?? 0) <= Date.now());
  let last: unknown;
  for (const model of usable.length ? usable : models) {
    const t0 = Date.now();
    try {
      const res = await llm().chat.completions.create({
        model,
        messages,
        ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
      });
      log.debug(`${model} completion in ${Date.now() - t0}ms`);
      downUntil.delete(model);
      return firstMessage(res);
    } catch (e) {
      last = e;
      if (!isUnavailable(e)) throw e;
      downUntil.set(model, Date.now() + COOLDOWN_MS);
      log.warn(`${model} unavailable (${(e as Error).message.slice(0, 120)})${model === models.at(-1) ? "" : ", trying the next model"}`);
    }
  }
  throw last;
}

function firstMessage(res: OpenAI.Chat.Completions.ChatCompletion) {
  const choice = res.choices[0];
  if (!choice) throw new Error("LLM returned no choices");
  return choice.message;
}

/** Ask for a JSON object back. Tolerates code fences and extra prose. */
export async function completeJson<T>(system: string, user: string): Promise<T> {
  const msg = await complete([
    { role: "system", content: system + "\n\nReply with a single JSON object and nothing else." },
    { role: "user", content: user },
  ]);
  return extractJson<T>(msg.content ?? "");
}

export function extractJson<T>(text: string): T {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error(`LLM did not return JSON: ${text.slice(0, 200)}`);
  return JSON.parse(body.slice(start, end + 1)) as T;
}
