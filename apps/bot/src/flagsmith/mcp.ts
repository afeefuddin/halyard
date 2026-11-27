import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { config } from "../config.js";
import { logger } from "../log.js";

const log = logger("mcp");

export interface ToolArgs {
  path?: Record<string, unknown>;
  query?: Record<string, unknown>;
  body?: Record<string, unknown>;
}

export interface CallOpts {
  /** Total attempts for idempotent tools (GET/PUT/DELETE). POST tools are never retried. Default 3. */
  attempts?: number;
}

interface ToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  properties: Record<string, unknown>;
  /** From the server's annotations (GET/PUT/DELETE are idempotent, POST isn't). */
  idempotent: boolean;
  readOnly: boolean;
  destructive: boolean;
}

/** A Flagsmith failure with enough detail for callers to decide what to do. */
export class FlagsmithError extends Error {
  readonly status?: number;
  readonly transient: boolean;
  readonly tool?: string;
  constructor(message: string, opts: { status?: number; transient?: boolean; tool?: string } = {}) {
    super(message);
    this.name = "FlagsmithError";
    this.status = opts.status;
    this.tool = opts.tool;
    this.transient = opts.transient ?? (opts.status === undefined || opts.status === 429 || opts.status >= 500);
  }
}

export function isTransient(e: unknown): boolean {
  return e instanceof FlagsmithError ? e.transient : true; // unknown errors (network, timeouts) are worth retrying
}

const RETRY_BASE_MS = Number(process.env.FLAGSMITH_RETRY_BASE_MS ?? 300);
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const backoff = (attempt: number) => RETRY_BASE_MS * 2 ** attempt;

/** Minimal surface of the MCP SDK client we use (lets tests substitute a fake). */
export interface McpClientLike {
  listTools(params?: { cursor?: string }): Promise<{
    tools: {
      name: string;
      description?: string;
      inputSchema?: { properties?: unknown; [k: string]: unknown };
      annotations?: { idempotentHint?: boolean; readOnlyHint?: boolean; destructiveHint?: boolean };
    }[];
    nextCursor?: string;
  }>;
  callTool(params: { name: string; arguments: Record<string, unknown> }): Promise<{
    content?: unknown;
    structuredContent?: unknown;
    isError?: boolean;
  }>;
  close(): Promise<void>;
  onclose?: () => void;
}

async function defaultConnect(): Promise<McpClientLike> {
  const transport = new StreamableHTTPClientTransport(new URL(config.flagsmith.mcpUrl), {
    requestInit: { headers: { Authorization: `Api-Key ${config.flagsmith.apiKey}` } },
  });
  const client = new Client({ name: "halyard", version: "0.1.0" });
  await client.connect(transport);
  return client as unknown as McpClientLike;
}

/**
 * Client for the hosted Flagsmith MCP server (https://mcp.flagsmith.com).
 *
 * - The server is generated from Flagsmith's OpenAPI spec by FastMCP, which flattens
 *   path/query/body into one argument object (suffixing clashes, e.g. `id__path`).
 *   We read each tool's input schema on connect and map {path, query, body} onto it.
 * - Transport failures drop the session and reconnect on the next call.
 * - Idempotent tools are retried with backoff on transient errors; POST tools are not,
 *   because we can't know whether the first attempt was applied.
 */
export class FlagsmithMcp {
  private client?: McpClientLike;
  private tools = new Map<string, ToolInfo>();
  private connecting?: Promise<void>;
  connectFn: () => Promise<McpClientLike> = defaultConnect;

  async connect(): Promise<void> {
    if (this.client) return;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      const client = await this.connectFn();
      const tools = new Map<string, ToolInfo>();
      let cursor: string | undefined;
      do {
        const res = await client.listTools({ cursor });
        for (const t of res.tools) {
          tools.set(t.name, {
            name: t.name,
            description: t.description ?? "",
            inputSchema: (t.inputSchema ?? {}) as Record<string, unknown>,
            properties: (t.inputSchema?.properties ?? {}) as Record<string, unknown>,
            // Retry only what the server says is safe to repeat; unannotated tools are treated as unsafe.
            idempotent: t.annotations?.idempotentHint === true || t.annotations?.readOnlyHint === true,
            // Unannotated tools are treated as writes.
            readOnly: t.annotations?.readOnlyHint === true,
            destructive: t.annotations?.destructiveHint === true,
          });
        }
        cursor = res.nextCursor;
      } while (cursor);
      const previousOnClose = client.onclose;
      client.onclose = () => {
        previousOnClose?.();
        if (this.client === client) {
          log.warn("MCP session closed; will reconnect on next call");
          this.client = undefined;
        }
      };
      this.tools = tools;
      this.client = client;
      log.info(`connected to ${config.flagsmith.mcpUrl} (${tools.size} tools)`);
    })();
    try {
      await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  /** Drop the current session; the next call reconnects. */
  async reset(): Promise<void> {
    const c = this.client;
    this.client = undefined;
    await c?.close().catch(() => {});
  }

  toolNames(): string[] {
    return [...this.tools.keys()].sort();
  }

  toolSchema(name: string): Record<string, unknown> | undefined {
    return this.tools.get(name)?.properties;
  }

  /** Every tool the server offers, for the agent's catalogue. */
  catalog(): { name: string; readOnly: boolean; destructive: boolean; description: string }[] {
    return [...this.tools.values()]
      .map((t) => ({ name: t.name, readOnly: t.readOnly, destructive: t.destructive, description: t.description }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  info(name: string): Omit<ToolInfo, "properties"> | undefined {
    const t = this.tools.get(name);
    if (!t) return undefined;
    const { properties: _p, ...rest } = t;
    return rest;
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  isIdempotent(name: string): boolean {
    return this.tools.get(name)?.idempotent ?? false;
  }

  buildArgs(name: string, args: ToolArgs): Record<string, unknown> {
    const props = this.tools.get(name)?.properties ?? {};
    const out: Record<string, unknown> = {};
    const nestedBody: Record<string, unknown> = {};
    const place = (k: string, v: unknown, loc: "path" | "query" | "body") => {
      if (v === undefined) return;
      const suffixed = `${k}__${loc}`;
      if (suffixed in props) out[suffixed] = v;
      else if (k in props) out[k] = v;
      else if (loc === "body" && "body" in props) nestedBody[k] = v;
      else out[k] = v;
    };
    for (const [k, v] of Object.entries(args.path ?? {})) place(k, v, "path");
    for (const [k, v] of Object.entries(args.query ?? {})) place(k, v, "query");
    for (const [k, v] of Object.entries(args.body ?? {})) place(k, v, "body");
    if (Object.keys(nestedBody).length) out.body = nestedBody;
    return out;
  }

  async call<T = unknown>(name: string, args: ToolArgs = {}, opts: CallOpts = {}): Promise<T> {
    await this.connect();
    return this.callBuilt<T>(name, this.buildArgs(name, args), opts);
  }

  /** Call with arguments already in the server's flat shape (as the agent sees the tool's input schema). */
  async callFlat<T = unknown>(name: string, args: Record<string, unknown>, opts: CallOpts = {}): Promise<T> {
    await this.connect();
    return this.callBuilt<T>(name, args, opts);
  }

  private async callBuilt<T>(name: string, built: Record<string, unknown>, opts: CallOpts): Promise<T> {
    if (!this.tools.has(name)) throw new FlagsmithError(`Flagsmith MCP server has no tool "${name}"`, { tool: name, transient: false });
    const idempotent = this.isIdempotent(name);
    const attempts = idempotent ? Math.max(1, opts.attempts ?? 3) : 1;
    let last: unknown;
    for (let attempt = 0; attempt < attempts; attempt++) {
      if (attempt > 0) {
        await sleep(backoff(attempt - 1));
        log.warn(`retrying ${name} (attempt ${attempt + 1}/${attempts})`);
      }
      try {
        return await this.callOnce<T>(name, built);
      } catch (e) {
        last = e;
        if (!isTransient(e)) throw e;
      }
    }
    throw last;
  }

  private async callOnce<T>(name: string, built: Record<string, unknown>): Promise<T> {
    await this.connect();
    log.debug(`call ${name}`, built);
    let res: Awaited<ReturnType<McpClientLike["callTool"]>>;
    try {
      res = await this.client!.callTool({ name, arguments: built });
    } catch (e) {
      // Transport/session failure: drop the session so the next attempt reconnects.
      await this.reset();
      throw new FlagsmithError(`Flagsmith MCP transport error on ${name}: ${(e as Error).message}`, { tool: name, transient: true });
    }
    const text = Array.isArray(res.content)
      ? (res.content as { type: string; text?: string }[])
          .filter((c) => c.type === "text")
          .map((c) => c.text ?? "")
          .join("\n")
      : "";
    if (res.isError) {
      const m = /HTTP error (\d{3})/.exec(text);
      const status = m ? Number(m[1]) : undefined;
      throw new FlagsmithError(`Flagsmith ${name} failed${status ? ` (${status})` : ""}: ${text.slice(0, 500)}`, {
        status,
        tool: name,
        // The server's own upstream timeout/connection errors are worth retrying (only idempotent calls are retried).
        // Any other tool error with no HTTP status is most likely bad arguments: not worth retrying.
        transient: status !== undefined ? status === 429 || status >= 500 : /timed out|ReadTimeout|ConnectTimeout|ConnectError|RemoteProtocolError/i.test(text),
      });
    }
    const structured = res.structuredContent as Record<string, unknown> | undefined;
    if (structured && typeof structured === "object") {
      const keys = Object.keys(structured);
      if (keys.length === 1 && keys[0] === "result") return structured.result as T; // FastMCP wraps non-objects
      return structured as T;
    }
    if (!text) return undefined as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      return text as T;
    }
  }

  async close() {
    await this.reset();
  }
}

export const mcp = new FlagsmithMcp();
