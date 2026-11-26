import fs from "node:fs";
import path from "node:path";
import { config } from "../config.js";

export interface CodeRef {
  flag: string;
  file: string; // relative to repoDir
  line: number;
  text: string;
}

// Calls that take a flag name as the first argument in Flagsmith SDKs (JS, Python, etc).
const CALL_RE =
  /\b(isFeatureEnabled|getFeatureValue|hasFeature|getValue|is_feature_enabled|get_feature_value|getFlag|isEnabled)\s*\(\s*['"`]([A-Za-z0-9_.\-]+)['"`]/g;

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "coverage", "vendor", "__pycache__"]);
const CODE_EXT = /\.(m?[jt]sx?|cjs|py|rb|go|java|kt|swift|php|cs|vue|svelte)$/i;
const MAX_FILE = 1_000_000;

function walk(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walk(p, out);
    } else if (e.isFile() && CODE_EXT.test(e.name)) out.push(p);
  }
  return out;
}

function files(): string[] {
  return config.codeDirs.map((d) => path.resolve(config.repoDir, d)).flatMap((d) => walk(d));
}

function eachLine(fn: (rel: string, lineNo: number, text: string) => void) {
  for (const abs of files()) {
    let src: string;
    try {
      if (fs.statSync(abs).size > MAX_FILE) continue;
      src = fs.readFileSync(abs, "utf8");
    } catch {
      continue;
    }
    const rel = path.relative(config.repoDir, abs);
    src.split("\n").forEach((text, i) => fn(rel, i + 1, text));
  }
}

/** Every flag name used through a Flagsmith SDK call, with locations. */
export async function scanFlagUsages(): Promise<CodeRef[]> {
  const refs: CodeRef[] = [];
  eachLine((file, line, text) => {
    for (const m of text.matchAll(CALL_RE)) refs.push({ flag: m[2], file, line, text: text.trim().slice(0, 200) });
  });
  return refs;
}

/** Any quoted mention of a flag name, used before opening a cleanup PR. */
export async function findReferences(flag: string): Promise<CodeRef[]> {
  const escaped = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`['"\`]${escaped}['"\`]`);
  const refs: CodeRef[] = [];
  eachLine((file, line, text) => {
    if (re.test(text)) refs.push({ flag, file, line, text: text.trim().slice(0, 200) });
  });
  return refs;
}

export function readFileSafe(rel: string, maxBytes = 60_000): string | null {
  const abs = path.resolve(config.repoDir, rel);
  if (!abs.startsWith(config.repoDir + path.sep)) return null;
  try {
    return fs.readFileSync(abs).subarray(0, maxBytes).toString("utf8");
  } catch {
    return null;
  }
}
