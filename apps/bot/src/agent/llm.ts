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

export async function complete(messages: Message[], tools?: Tool[]) {
  const t0 = Date.now();
  const res = await llm().chat.completions.create({
    model: config.llm.model,
    messages,
    ...(tools?.length ? { tools, tool_choice: "auto" as const } : {}),
  });
  log.debug(`completion in ${Date.now() - t0}ms`);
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
