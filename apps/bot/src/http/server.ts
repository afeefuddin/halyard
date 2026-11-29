import http from "node:http";
import { timingSafeEqual } from "node:crypto";
import { config } from "../config.js";
import { logger } from "../log.js";
import { events, identities, rollouts, type IncomingEvent, type IncomingIdentity } from "../store/repo.js";
import { stagePct } from "../runner/rollout.js";

const log = logger("http");

function readBody(req: http.IncomingMessage, limit = 2_000_000): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
}

const LOOPBACK = new Set(["127.0.0.1", "::1", "localhost"]);

export function authorized(header: string | undefined, token: string): boolean {
  if (!token) return true;
  const got = Buffer.from(header ?? "");
  const want = Buffer.from(`Bearer ${token}`);
  return got.length === want.length && timingSafeEqual(got, want);
}

/**
 * Receives traffic events from the app (sample store) so the runner can compute error rates,
 * and the app's identities (name + traits) so identity lookups use the same targeting.
 * Loopback by default. Listening anywhere else requires HALYARD_EVENTS_TOKEN, because forged
 * events could trigger (or suppress) rollbacks.
 */
export function startHttp(): http.Server {
  if (!LOOPBACK.has(config.httpHost) && !config.eventsToken) {
    throw new Error(`HALYARD_HOST=${config.httpHost} is not loopback: set HALYARD_EVENTS_TOKEN so only your app can send events`);
  }
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://localhost");
      if (req.method === "GET" && url.pathname === "/health") return json(res, 200, { ok: true });
      if (url.pathname !== "/health" && !authorized(req.headers.authorization, config.eventsToken)) return json(res, 401, { error: "unauthorized" });
      // Browsers can't send a cross-site JSON POST without a CORS preflight (which we never answer),
      // so requiring application/json and rejecting any Origin keeps web pages on this machine out.
      if (req.headers.origin) return json(res, 403, { error: "browser requests are not accepted" });
      if (req.method === "POST" && url.pathname === "/events") {
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "use Content-Type: application/json" });
        const body = JSON.parse(await readBody(req)) as IncomingEvent | IncomingEvent[];
        const list = (Array.isArray(body) ? body : [body]).filter((e) => e && e.user_id && e.flag);
        events.insert(list);
        return json(res, 202, { accepted: list.length });
      }
      if (req.method === "POST" && url.pathname === "/identities") {
        // Who each user is (name + the traits the app evaluates flags with), so "why does Priya see X?" matches the app.
        if (!String(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "use Content-Type: application/json" });
        const body = JSON.parse(await readBody(req)) as IncomingIdentity | IncomingIdentity[];
        return json(res, 202, { accepted: identities.upsert(Array.isArray(body) ? body : [body]) });
      }
      if (req.method === "GET" && url.pathname === "/rollouts") {
        return json(
          res,
          200,
          rollouts.active().map((r) => ({ id: r.id, flag: r.flag, state: r.state, percent: stagePct(r), environment: r.environment, metrics: events.metrics(r.flag, { environment: r.environment, sinceMs: r.stage_started_at ?? 0 }) })),
        );
      }
      json(res, 404, { error: "not found" });
    } catch (e) {
      log.warn("request failed", e);
      json(res, 400, { error: (e as Error).message });
    }
  });
  server.listen(config.httpPort, config.httpHost, () =>
    log.info(`listening on http://${config.httpHost}:${config.httpPort}${config.eventsToken ? " (token required)" : ""}`),
  );
  return server;
}
