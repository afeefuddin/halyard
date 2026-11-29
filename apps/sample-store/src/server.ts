import http from "node:http";
import { checkout, chaos } from "./checkout.js";
import { storeHtml, viewFor } from "./pages.js";

const HTML = "text/html; charset=utf-8";

const PORT = Number(process.env.STORE_PORT ?? 4200);
// Loopback by default. Set STORE_HOST (e.g. your Tailscale IP) to open it from other devices;
// note /admin/errors (error injection) has no auth, so only bind to networks you trust.
const HOST = process.env.STORE_HOST ?? "127.0.0.1";

function send(res: http.ServerResponse, status: number, body: unknown, type = "application/json") {
  res.writeHead(status, { "Content-Type": type });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const user = url.searchParams.get("user") ?? "anonymous";
  try {
    if (req.method === "GET" && url.pathname === "/") return send(res, 200, storeHtml(user), HTML);
    if (req.method === "GET" && url.pathname === "/api/view") return send(res, 200, await viewFor(user));
    if (req.method === "GET" && url.pathname === "/checkout") {
      const cart = [19.99, 5.5, 42];
      try {
        return send(res, 200, await checkout(user, cart));
      } catch (e) {
        return send(res, 502, { error: (e as Error).message });
      }
    }
    if (url.pathname === "/admin/errors") {
      if (req.method === "POST") {
        const body = await readJson(req);
        chaos.newCheckoutErrorRate = Math.max(0, Math.min(1, Number(body.rate ?? 0)));
        console.log(`[store] new_checkout error rate set to ${(chaos.newCheckoutErrorRate * 100).toFixed(0)}%`);
      }
      return send(res, 200, { newCheckoutErrorRate: chaos.newCheckoutErrorRate });
    }
    if (url.pathname === "/health") return send(res, 200, { ok: true });
    send(res, 404, { error: "not found" });
  } catch (e) {
    send(res, 500, { error: (e as Error).message });
  }
});

server.listen(PORT, HOST, () => console.log(`[store] http://${HOST}:${PORT}  open /?user=user-1 (try other numbers for other shoppers)`));
