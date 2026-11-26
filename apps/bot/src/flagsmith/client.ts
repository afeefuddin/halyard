import { config } from "../config.js";
import { logger } from "../log.js";
import { backoff, FlagsmithError, isTransient, mcp, sleep } from "./mcp.js";

const log = logger("flagsmith");

export interface Environment {
  id: number;
  name: string;
  api_key: string;
  use_v2_feature_versioning?: boolean;
}

export interface EnvFeatureState {
  enabled: boolean;
  feature_state_value?: unknown;
  updated_at?: string;
  [k: string]: unknown;
}

export interface Feature {
  id: number;
  name: string;
  type?: string;
  description?: string | null;
  default_enabled?: boolean;
  initial_value?: string | null;
  created_date?: string;
  is_archived?: boolean;
  owners?: unknown[];
  multivariate_options?: { id: number; string_value?: string | null; default_percentage_allocation?: number }[];
  environment_feature_state?: EnvFeatureState | null;
  num_segment_overrides?: number | null;
  num_identity_overrides?: number | null;
  last_modified_in_current_environment?: string | null;
  [k: string]: unknown;
}

export interface SegmentCondition {
  operator: string;
  property?: string | null;
  value?: string | null;
  [k: string]: unknown;
}
export interface SegmentRule {
  type: "ALL" | "ANY" | "NONE";
  rules?: SegmentRule[];
  conditions?: SegmentCondition[];
  [k: string]: unknown;
}
export interface Segment {
  id: number;
  name: string;
  rules: SegmentRule[];
  feature?: number | null;
}

export interface FeatureSegment {
  id: number;
  segment: number;
  priority: number;
  environment: number;
  segment_name?: string;
}

export interface IdentityFlag {
  feature: { id: number; name: string; type: string };
  enabled: boolean;
  feature_state_value: unknown;
  variant?: string | null;
  reason?: string | null;
}

function list<T>(x: unknown): T[] {
  if (Array.isArray(x)) return x as T[];
  if (x && typeof x === "object" && Array.isArray((x as { results?: unknown }).results)) return (x as { results: T[] }).results;
  return [];
}

export const ROLLOUT_SEGMENT_PREFIX = "halyard_rollout_";
export function rolloutSegmentName(flag: string, env: string) {
  return `${ROLLOUT_SEGMENT_PREFIX}${flag}__${env}`.slice(0, 200);
}

export function percentageRules(pct: number): SegmentRule[] {
  return [
    {
      type: "ALL",
      rules: [{ type: "ANY", conditions: [{ operator: "PERCENTAGE_SPLIT", property: null, value: String(pct) }] }],
    },
  ];
}

/** All PERCENTAGE_SPLIT conditions in a segment (references into seg.rules, so they can be edited in place). */
export function splitConditions(seg: Segment): SegmentCondition[] {
  const out: SegmentCondition[] = [];
  const walk = (rules: SegmentRule[] | undefined) => {
    for (const r of rules ?? []) {
      for (const c of r.conditions ?? []) if (c.operator === "PERCENTAGE_SPLIT") out.push(c);
      walk(r.rules);
    }
  };
  walk(seg.rules);
  return out;
}

/** The split value, or null if the segment has none. Throws if it has more than one (ambiguous). */
export function readSplit(seg: Segment): number | null {
  const conds = splitConditions(seg);
  if (!conds.length) return null;
  if (conds.length > 1) throw new FlagsmithError(`Segment "${seg.name}" has ${conds.length} percentage-split rules; expected 1`, { transient: false });
  return Number(conds[0].value);
}

const FEATURE_CACHE_MS = Number(process.env.FLAGSMITH_CACHE_MS ?? 15_000);

class FlagsmithClient {
  private envCache?: { at: number; envs: Environment[] };
  private featureCache = new Map<string, { at: number; value: Promise<Feature[]> }>();

  get projectId() {
    return config.flagsmith.projectId;
  }

  /** Call after any write so later reads see it. */
  invalidate() {
    this.featureCache.clear();
  }

  // ---------- environments ----------
  async environments(): Promise<Environment[]> {
    if (this.envCache && Date.now() - this.envCache.at < 5 * 60e3) return this.envCache.envs;
    let envs = list<Environment>(await mcp.call("list_environments", { query: { project: this.projectId } }));
    if (!envs.length) envs = list<Environment>(await mcp.call("list_project_environments", { path: { id: this.projectId } }));
    this.envCache = { at: Date.now(), envs };
    return envs;
  }

  /** Exact name, API key, or an unambiguous name prefix ("prod" → "production"). Never guesses between two. */
  async env(nameOrKey?: string): Promise<Environment> {
    const raw = nameOrKey || config.flagsmith.defaultEnvironment;
    const want = raw.toLowerCase();
    const envs = await this.environments();
    const exact = envs.find((e) => e.name.toLowerCase() === want) ?? envs.find((e) => e.api_key === raw);
    if (exact) return exact;
    const prefixed = envs.filter((e) => e.name.toLowerCase().startsWith(want));
    if (prefixed.length === 1) return prefixed[0];
    const known = envs.map((e) => e.name).join(", ");
    throw new FlagsmithError(
      prefixed.length > 1 ? `"${raw}" matches several environments (${prefixed.map((e) => e.name).join(", ")})` : `No Flagsmith environment called "${raw}". Known: ${known}`,
      { transient: false },
    );
  }

  // ---------- features ----------
  /** All flags with their state in `envName`. Cached briefly; pass fresh:true when a decision depends on it. */
  async features(envName?: string, opts: { includeArchived?: boolean; fresh?: boolean } = {}): Promise<Feature[]> {
    const key = `${envName ?? "-"}|${opts.includeArchived ? 1 : 0}`;
    const hit = this.featureCache.get(key);
    if (!opts.fresh && hit && Date.now() - hit.at < FEATURE_CACHE_MS) return hit.value;
    const value = this.fetchFeatures(envName, opts.includeArchived ?? false);
    this.featureCache.set(key, { at: Date.now(), value });
    value.catch(() => this.featureCache.delete(key)); // don't cache failures
    return value;
  }

  private async fetchFeatures(envName: string | undefined, includeArchived: boolean): Promise<Feature[]> {
    const env = envName ? await this.env(envName) : undefined;
    const out: Feature[] = [];
    for (let page = 1; page < 50; page++) {
      const res = await mcp.call<{ results?: Feature[]; next?: string | null }>("list_project_features", {
        path: { project_pk: this.projectId },
        query: { environment: env?.id, page, page_size: 100, ...(includeArchived ? {} : { is_archived: false }) },
      });
      const items = list<Feature>(res);
      out.push(...items);
      if (!res || !(res as { next?: unknown }).next || !items.length) break;
    }
    return out;
  }

  async feature(name: string, envName?: string, opts: { fresh?: boolean } = {}): Promise<Feature | undefined> {
    const all = await this.features(envName, { includeArchived: true, fresh: opts.fresh });
    return all.find((f) => f.name === name) ?? all.find((f) => f.name.toLowerCase() === name.toLowerCase());
  }

  async requireFeature(name: string, envName?: string, opts: { fresh?: boolean } = {}): Promise<Feature> {
    const f = await this.feature(name, envName, opts);
    if (!f) throw new FlagsmithError(`Flag "${name}" does not exist in Flagsmith`, { status: 404, transient: false });
    return f;
  }

  async featureSegments(envName: string, featureId: number): Promise<FeatureSegment[]> {
    const env = await this.env(envName);
    return list<FeatureSegment>(await mcp.call("list_feature_segments", { query: { environment: env.id, feature: featureId } }));
  }

  // ---------- segments ----------
  async segments(): Promise<Segment[]> {
    const out: Segment[] = [];
    for (let page = 1; page < 20; page++) {
      const res = await mcp.call<{ next?: string | null }>("list_project_segments", {
        path: { project_pk: this.projectId },
        query: { page, page_size: 100 },
      });
      const items = list<Segment>(res);
      out.push(...items);
      if (!res || !(res as { next?: unknown }).next || !items.length) break;
    }
    return out;
  }

  async segment(id: number, opts: { attempts?: number } = {}): Promise<Segment> {
    return mcp.call<Segment>("get_project_segment", { path: { project_pk: this.projectId, id } }, opts);
  }

  /**
   * Find the rollout segment by name, or create it. Safe to call again after a failure:
   * creates aren't retried automatically, so a retry of the whole step finds the segment by name instead of duplicating it.
   */
  async findOrCreateRolloutSegment(flag: string, envName: string): Promise<Segment> {
    const name = rolloutSegmentName(flag, envName);
    const existing = (await this.segments()).find((s) => s.name === name);
    if (existing) return existing;
    log.info(`creating segment ${name}`);
    const seg = await mcp.call<Segment>("create_project_segment", {
      path: { project_pk: this.projectId },
      body: { name, rules: percentageRules(0) },
    });
    this.invalidate();
    return seg;
  }

  /**
   * Set the rollout segment's percentage, then read it back to confirm.
   * Segments aren't versioned, so this is instant in v1 and v2 environments.
   * Edits the existing condition in place (keeping rule/condition ids) so Flagsmith updates
   * rather than appends; verification catches it if the server did something else.
   */
  async setSplit(segmentId: number, pct: number, opts: { attempts?: number } = {}): Promise<void> {
    const seg = await this.segment(segmentId, opts);
    if (!seg.name.startsWith(ROLLOUT_SEGMENT_PREFIX)) {
      throw new FlagsmithError(`Refusing to modify segment "${seg.name}": not managed by Halyard`, { transient: false });
    }
    const conds = splitConditions(seg);
    let rules: SegmentRule[];
    if (conds.length === 1) {
      conds[0].value = String(pct);
      rules = seg.rules;
    } else {
      rules = percentageRules(pct); // missing or duplicated: replace with a clean rule set
    }
    await mcp.call("update_project_segment", { path: { project_pk: this.projectId, id: segmentId }, body: { name: seg.name, rules } }, opts);
    this.invalidate();
    const after = splitConditions(await this.segment(segmentId, opts)).map((c) => Number(c.value));
    if (after.length !== 1 || after[0] !== pct) {
      throw new FlagsmithError(`Split on segment #${segmentId} did not apply: expected [${pct}], Flagsmith has [${after.join(", ")}]`, { transient: true });
    }
  }

  async getSplit(segmentId: number): Promise<number | null> {
    return readSplit(await this.segment(segmentId));
  }

  /** Attach the rollout segment to the flag with enabled=true. Idempotent: checks for an existing override first. */
  async ensureSegmentOverride(envName: string, featureId: number, segmentId: number): Promise<void> {
    const env = await this.env(envName);
    const existing = (await this.featureSegments(envName, featureId)).find((fs) => fs.segment === segmentId);
    if (existing) return;
    const featureState = {
      enabled: true,
      feature_state_value: { type: "unicode", string_value: null },
      feature_segment: { segment: segmentId, priority: 0 },
    };
    if (env.use_v2_feature_versioning) {
      await mcp.call("create_environment_feature_version", {
        path: { environment_pk: env.id, feature_pk: featureId },
        body: { feature_states_to_create: [featureState], publish_immediately: true },
      });
    } else {
      await mcp.call("create_segment_override", {
        path: { environment_api_key: env.api_key, feature_pk: featureId },
        body: featureState,
      });
    }
    this.invalidate();
  }

  // ---------- direct HTTP (things the MCP server doesn't expose) ----------
  private async http<T>(what: string, url: URL, init: RequestInit = {}, attempts = 3): Promise<T> {
    let last: unknown;
    const idempotent = (init.method ?? "GET") === "GET";
    for (let attempt = 0; attempt < (idempotent ? attempts : 1); attempt++) {
      if (attempt) await sleep(backoff(attempt - 1));
      try {
        const res = await fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
        if (!res.ok) throw new FlagsmithError(`Flagsmith ${what} failed (${res.status}): ${(await res.text()).slice(0, 200)}`, { status: res.status });
        return (await res.json()) as T;
      } catch (e) {
        last = e instanceof FlagsmithError ? e : new FlagsmithError(`Flagsmith ${what} failed: ${(e as Error).message}`, { transient: true });
        if (!isTransient(last)) throw last;
      }
    }
    throw last;
  }

  /** Edge API: a user's flags with the evaluation reason. transient=true so lookups don't create identities. */
  async identityFlags(envName: string, identifier: string, traits?: Record<string, unknown>): Promise<IdentityFlag[]> {
    const env = await this.env(envName);
    const url = new URL("/api/v1/identities/", config.flagsmith.edgeUrl);
    let body: { flags: IdentityFlag[] };
    if (traits && Object.keys(traits).length) {
      // POST here only evaluates (transient), so it's safe to treat as a read for retries.
      body = await this.http("identity lookup", url, {
        method: "POST",
        headers: { "X-Environment-Key": env.api_key, "Content-Type": "application/json" },
        body: JSON.stringify({
          identifier,
          transient: true,
          traits: Object.entries(traits).map(([trait_key, trait_value]) => ({ trait_key, trait_value, transient: true })),
        }),
      });
    } else {
      url.searchParams.set("identifier", identifier);
      url.searchParams.set("transient", "true");
      body = await this.http("identity lookup", url, { headers: { "X-Environment-Key": env.api_key } });
    }
    return body.flags;
  }

  /** Management REST API: the MCP server has no audit log tool. */
  async auditLog(opts: { search?: string; environment?: string; sinceIso?: string; limit?: number } = {}) {
    const url = new URL("/api/v1/audit/", config.flagsmith.apiUrl);
    url.searchParams.set("project", String(this.projectId));
    url.searchParams.set("page_size", String(opts.limit ?? 50));
    if (opts.search) url.searchParams.set("search", opts.search);
    if (opts.environment) url.searchParams.set("environments", String((await this.env(opts.environment)).id));
    const rows = list<{ created_date: string; log: string; author?: { email?: string } | null; related_object_type?: string }>(
      await this.http("audit log", url, { headers: { Authorization: `Api-Key ${config.flagsmith.apiKey}` } }),
    );
    return rows
      .filter((r) => !opts.sinceIso || r.created_date >= opts.sinceIso)
      .map((r) => ({ at: r.created_date, log: r.log, author: r.author?.email ?? "system", type: r.related_object_type }));
  }

  // ---------- code references / experiments / archive ----------
  async codeReferences(featureId: number) {
    if (!mcp.has("get_feature_code_references")) return null;
    try {
      return await mcp.call<{ code_references: { file_path: string; line_number: number; permalink: string }[] }>(
        "get_feature_code_references",
        { path: { project_pk: this.projectId, feature_pk: featureId } },
      );
    } catch (e) {
      if (e instanceof FlagsmithError && (e.status === 404 || e.status === 403)) return null; // not set up for this project
      throw e;
    }
  }

  async experiments(envName: string) {
    const env = await this.env(envName);
    return list<{ id: number; name: string; feature: number; status: string }>(
      await mcp.call("list_experiments", { path: { environment_api_key: env.api_key } }),
    );
  }

  async experimentResults(envName: string, experimentId: number) {
    const env = await this.env(envName);
    return mcp.call<Record<string, unknown>>("get_experiment_results", {
      path: { environment_api_key: env.api_key, experiment_id: experimentId },
    });
  }

  async setArchived(featureId: number, archived: boolean): Promise<void> {
    const f = await mcp.call<Feature>("get_feature_flag", { path: { project_pk: this.projectId, id: featureId } });
    await mcp.call("update_feature", {
      path: { project_pk: this.projectId, id: featureId },
      body: { name: f.name, description: f.description ?? "", is_archived: archived },
    });
    this.invalidate();
  }

  // ---------- links ----------
  async dashboardLink(featureName?: string, envName?: string): Promise<string> {
    const base = config.flagsmith.dashboardUrl;
    try {
      const env = await this.env(envName);
      const url = `${base}/project/${this.projectId}/environment/${env.api_key}/features`;
      return featureName ? `${url}?search=${encodeURIComponent(featureName)}` : url;
    } catch {
      return `${base}/project/${this.projectId}`;
    }
  }
}

export const flagsmith = new FlagsmithClient();
