/**
 * GitHub credentials. Prefers a GitHub App (acts as "<app>[bot]"), falls back to a personal token.
 * App tokens last an hour; we mint one per installation and refresh it a few minutes early.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import { config } from "../config.js";

const API = "https://api.github.com";

export function usingApp(): boolean {
  return !!config.github.appId && fs.existsSync(config.github.appKeyPath);
}

function appJwt(): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const now = Math.floor(Date.now() / 1000);
  // iat 60s in the past for clock drift; GitHub caps exp at 10 minutes.
  const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: config.github.appId })}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(body), fs.readFileSync(config.github.appKeyPath, "utf8")).toString("base64url");
  return `${body}.${sig}`;
}

async function asApp<T>(method: string, path: string): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    method,
    headers: { Authorization: `Bearer ${appJwt()}`, Accept: "application/vnd.github+json", "User-Agent": "halyard-bot" },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub App ${method} ${path} failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
  return (await res.json()) as T;
}

let cached: { token: string; until: number } | undefined;
let pending: Promise<string> | undefined;
/** Every token handed out, so error messages can be scrubbed of all of them. */
const issued = new Set<string>();

export async function githubToken(): Promise<string> {
  if (!usingApp()) return config.github.token;
  if (cached && Date.now() < cached.until) return cached.token;
  pending ??= (async () => {
    try {
      const inst = await asApp<{ id: number }>("GET", `/repos/${config.github.repo}/installation`);
      const t = await asApp<{ token: string; expires_at: string }>("POST", `/app/installations/${inst.id}/access_tokens`);
      cached = { token: t.token, until: new Date(t.expires_at).getTime() - 5 * 60_000 };
      issued.add(t.token);
      return t.token;
    } finally {
      pending = undefined;
    }
  })();
  return pending;
}

/** Name and email that make commits show the bot's avatar on GitHub. */
export async function commitIdentity(): Promise<{ name: string; email: string }> {
  if (!usingApp()) return { name: "Halyard", email: "halyard@users.noreply.github.com" };
  const app = await asApp<{ slug: string }>("GET", "/app");
  const login = `${app.slug}[bot]`;
  const user = (await fetch(`${API}/users/${encodeURIComponent(login)}`, { headers: { "User-Agent": "halyard-bot" } }).then((r) => r.json())) as { id?: number };
  return { name: login, email: `${user.id ?? 0}+${login}@users.noreply.github.com` };
}

/** Remove any GitHub credential from a message before it reaches logs or Slack. */
export function scrub(msg: string): string {
  for (const t of [config.github.token, ...issued]) if (t) msg = msg.split(t).join("***");
  return msg;
}
