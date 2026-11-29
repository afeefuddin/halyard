export interface DiffFile {
  filename: string;
  status?: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export interface Score {
  score: number;
  categories: string[]; // categories that contributed (used for learning)
  reasons: string[];
  riskyFiles: string[];
}

interface Rule {
  category: string;
  points: number;
  reason: string;
  test: (f: DiffFile, added: string) => boolean;
}

const addedLines = (patch = "") =>
  patch
    .split("\n")
    .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
    .map((l) => l.slice(1))
    .join("\n");

const isTest = (f: string) => /(^|\/)(__tests__|tests?|spec)\/|\.(test|spec)\.[jt]sx?$|_test\.(go|py)$/.test(f);
const isDoc = (f: string) => /\.(md|mdx|rst|txt)$/i.test(f) || f.startsWith("docs/");
const isStyle = (f: string) => /\.(css|scss|less|svg|png|jpg)$/i.test(f);

const RAISE: Rule[] = [
  { category: "payments", points: 35, reason: "touches payments", test: (f, a) => /payment|stripe|billing|charge|invoice|refund/i.test(f.filename + a) },
  { category: "auth", points: 30, reason: "touches auth/sessions", test: (f, a) => /auth|login|session|password|oauth|jwt|permission/i.test(f.filename) || /jwt|password|session/i.test(a) },
  { category: "checkout", points: 25, reason: "touches checkout", test: (f, a) => /checkout|cart|order/i.test(f.filename) || /checkout/i.test(a) },
  { category: "pricing", points: 25, reason: "changes pricing", test: (f, a) => /pricing|price|discount|coupon/i.test(f.filename) || /\b(price|discount|coupon)\w*\s*[=:]/i.test(a) },
  { category: "migrations", points: 30, reason: "includes a migration", test: (f) => /migration|\.sql$|schema\.(prisma|rb)$/i.test(f.filename) },
  { category: "external_api", points: 15, reason: "adds external API calls", test: (_f, a) => /\bfetch\(|axios\.|http\.request|requests\.(get|post)|new URL\(/.test(a) },
];

const FLAG_CHECK = /isFeatureEnabled|getFeatureValue|hasFeature|is_feature_enabled|get_feature_value/;

export function scoreDiff(files: DiffFile[], weights: Record<string, number> = {}): Score {
  const code = files.filter((f) => !isTest(f.filename) && !isDoc(f.filename) && !isStyle(f.filename));
  const categories = new Set<string>();
  const reasons: string[] = [];
  const riskyFiles = new Set<string>();
  let score = 0;

  for (const rule of RAISE) {
    const hits = code.filter((f) => rule.test(f, addedLines(f.patch)));
    if (!hits.length) continue;
    const pts = Math.max(0, rule.points + (weights[rule.category] ?? 0));
    score += pts;
    categories.add(rule.category);
    reasons.push(rule.reason);
    hits.forEach((h) => riskyFiles.add(h.filename));
  }

  // Money leaving through a new outside call is riskier than either alone (a new payment provider, a refund API…).
  const rule = (c: string) => RAISE.find((r) => r.category === c)!;
  const moneyOut = code.filter((f) => rule("payments").test(f, addedLines(f.patch)) && rule("external_api").test(f, addedLines(f.patch)));
  if (moneyOut.length) {
    score += Math.max(0, 15 + (weights.payments_external ?? 0));
    categories.add("payments_external");
    reasons.push("sends payment data to an outside service");
  }

  const userFacingAdds = code.reduce((n, f) => n + f.additions, 0);
  if (userFacingAdds > 150) {
    score += Math.max(0, 10 + (weights.large_change ?? 0));
    categories.add("large_change");
    reasons.push(`${userFacingAdds} lines of behaviour change`);
  }

  // Things that lower risk
  if (files.length && !code.length) {
    score -= 40;
    reasons.push("only tests/docs/styles");
  }
  const added = code.map((f) => addedLines(f.patch)).join("\n");
  if (FLAG_CHECK.test(added)) {
    score -= 40;
    reasons.push("already behind a flag");
  }
  const pureRename = code.length > 0 && code.every((f) => f.status === "renamed" && f.additions === 0);
  if (pureRename) {
    score -= 30;
    reasons.push("rename only");
  }

  return { score: Math.max(0, Math.min(100, score)), categories: [...categories], reasons, riskyFiles: [...riskyFiles] };
}

/** Suggest a flag name from the risky files, e.g. src/checkout/payment.ts -> checkout_payment_v2 */
export function suggestFlagName(files: string[]): string {
  const f = files[0] ?? "change";
  const parts = f
    .replace(/\.[a-z]+$/i, "")
    .split("/")
    .filter((p) => !["src", "app", "lib", "apps", "index", "server"].includes(p))
    .slice(-2)
    .map((p) => p.replace(/[^a-z0-9]+/gi, "_").toLowerCase());
  return `${parts.join("_") || "change"}_v2`;
}
