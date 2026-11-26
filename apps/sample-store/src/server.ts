import http from "node:http";
import { checkout, chaos } from "./checkout.js";
import { homePage } from "./home.js";

const PORT = Number(process.env.STORE_PORT ?? 4200);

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
    if (req.method === "GET" && url.pathname === "/") {
      const page = await homePage(user);
      const html = `<!doctype html><meta charset="utf-8"><title>Sample Store</title>
<body style="font-family:system-ui;max-width:640px;margin:40px auto;padding:0 16px">
${page.banner ? `<div style="background:#fde68a;padding:8px 12px;border-radius:6px">${page.banner}</div>` : ""}
<h1>${page.headline}</h1><p>Hello <b>${user.replace(/[<>&"]/g, "")}</b>. Search engine: ${page.search}</p>
<p><a href="/checkout?user=${encodeURIComponent(user)}">Checkout</a></p></body>`;
      return send(res, 200, html, "text/html; charset=utf-8");
    }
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

server.listen(PORT, "127.0.0.1", () => console.log(`[store] http://127.0.0.1:${PORT}  (try /?user=123 and /checkout?user=123)`));
