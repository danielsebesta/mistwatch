import type {
  InsightExpensive,
  InsightExternal,
  InsightFailure,
  InsightModel,
  InsightModelRow,
  InsightRoute,
  InsightsResponse,
  UsageRange,
} from "../shared/api.ts";
import { genMs, tokPerS } from "../shared/speed.ts";
import type { DB } from "./db.ts";
import type { ModelNames } from "./modelnames.ts";
import type { PriceBook } from "./pricing.ts";
import type { InsightRow } from "./types.ts";

export const SPAN_S: Record<string, number> = { "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400 };
// The yardstick for "what would auto have cost without routing": one strong model for everything.
export const REFERENCE_MODEL = "mistral-large-4-0";
export const FELL_BACK = " · fell back from ";
const TOP_EXPENSIVE = 10;
const TOP_FAILURES = 12;
const TOP_ROUTE_MODELS = 4;
const CHAT = "/v1/chat/completions";

const quantile = (xs: number[], p: number): number | null => {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))] ?? null;
};
const sum = (xs: number[]): number => xs.reduce((a, b) => a + b, 0);
// router calls are bookkeeping, not requests the user made
const isRequest = (r: InsightRow): boolean => r.source === "proxy" && r.client !== "(router)";
const isRouter = (r: InsightRow): boolean => r.source === "proxy" && r.client === "(router)";
const isSide = (r: InsightRow): boolean => r.route?.startsWith("side call") === true;
const levelOf = (route: string | null): number | null => {
  const m = route === null ? null : /^level (\d+)/.exec(route);
  return m?.[1] === undefined ? null : Number(m[1]);
};

export const insights = (
  db: DB,
  prices: PriceBook,
  names: ModelNames,
  range: UsageRange,
  now: number,
): InsightsResponse => {
  const span = Object.hasOwn(SPAN_S, range) ? SPAN_S[range] : undefined;
  if (span === undefined) throw new Error("unknown range");
  const since = now - span;
  const rows = db.insightRows(since, now + 1);
  const fails = db.failureRows(since, now + 1);
  const reqs = rows.filter(isRequest);
  const routerRows = rows.filter(isRouter);
  const name = (m: string | null): string | null => (m ? names.display(m) : null);
  const modelOf = (m: string | null): string => m ?? "unknown";

  // ---- how auto routed
  const autoRows = reqs.filter((r) => r.route !== null);
  const directRows = reqs.filter((r) => r.route === null && r.endpoint === CHAT);
  const groupOf = (key: string, label: string, rs: InsightRow[]): InsightRoute => {
    const by = new Map<string, InsightRow[]>();
    for (const r of rs) by.set(modelOf(r.model), [...(by.get(modelOf(r.model)) ?? []), r]);
    const models: InsightModel[] = [...by.entries()]
      .map(([model, mr]) => ({
        model,
        name: names.display(model),
        requests: mr.length,
        cost_eur: sum(mr.map((r) => r.cost_eur)),
      }))
      .sort((a, b) => b.requests - a.requests)
      .slice(0, TOP_ROUTE_MODELS);
    return { key, label, requests: rs.length, cost_eur: sum(rs.map((r) => r.cost_eur)), models };
  };
  const levels = [...new Set(autoRows.map((r) => levelOf(r.route)).filter((l): l is number => l !== null))].sort(
    (a, b) => a - b,
  );
  const groups: InsightRoute[] = levels.map((l) =>
    groupOf(
      `level-${l}`,
      `Level ${l}`,
      autoRows.filter((r) => levelOf(r.route) === l),
    ),
  );
  const side = autoRows.filter(isSide);
  if (side.length > 0) groups.push(groupOf("side", "Side calls (titles, smart approve)", side));
  if (directRows.length > 0) groups.push(groupOf("direct", "Model picked by you", directRows));
  const refCost = sum(
    autoRows.map((r) =>
      r.prompt_tokens === null
        ? r.cost_eur
        : prices.costEur(REFERENCE_MODEL, r.prompt_tokens, r.completion_tokens ?? 0, r.cached_tokens ?? 0)[0],
    ),
  );

  // ---- cache
  const withPrompt = reqs.filter((r) => r.prompt_tokens !== null);
  const promptTotal = sum(withPrompt.map((r) => r.prompt_tokens ?? 0));
  const cachedTotal = sum(withPrompt.map((r) => Math.min(r.cached_tokens ?? 0, r.prompt_tokens ?? 0)));
  const savedUsd = sum(
    withPrompt.map((r) => {
      const [p] = prices.lookup(r.model);
      const c = Math.min(r.cached_tokens ?? 0, r.prompt_tokens ?? 0);
      return (c * (p.input - (p.cached ?? p.input))) / 1e6;
    }),
  );

  // ---- the router's own rating calls
  const routerCost = sum(routerRows.map((r) => r.cost_eur));
  const totalCost = sum(reqs.map((r) => r.cost_eur)) + routerCost;
  const rated = autoRows.filter((r) => levelOf(r.route) !== null).length;

  // ---- per model
  const failCount = new Map<string, number>();
  for (const f of fails) failCount.set(modelOf(f.model), (failCount.get(modelOf(f.model)) ?? 0) + 1);
  const byModel = new Map<string, InsightRow[]>();
  for (const r of reqs) if (r.model) byModel.set(r.model, [...(byModel.get(r.model) ?? []), r]);
  const models: InsightModelRow[] = [...byModel.entries()]
    .map(([model, mr]): InsightModelRow => {
      const prompt = sum(mr.map((r) => r.prompt_tokens ?? 0));
      const cached = sum(mr.map((r) => Math.min(r.cached_tokens ?? 0, r.prompt_tokens ?? 0)));
      const ttft = mr.flatMap((r) => (r.ttft_ms === null ? [] : [r.ttft_ms]));
      const speeds = mr.flatMap((r) => {
        const ms = genMs(r.latency_ms, r.ttft_ms);
        return ms === null || !r.completion_tokens ? [] : [tokPerS(r.completion_tokens, ms)];
      });
      const cost = sum(mr.map((r) => r.cost_eur));
      return {
        model,
        name: names.display(model),
        requests: mr.length,
        cost_eur: cost,
        avg_cost_eur: cost / mr.length,
        avg_prompt_tokens: prompt / mr.length,
        cache_pct: prompt > 0 ? (cached / prompt) * 100 : null,
        ttft_p50_ms: quantile(ttft, 0.5),
        ttft_p95_ms: quantile(ttft, 0.95),
        tok_s_p50: quantile(speeds, 0.5),
        failures: failCount.get(model) ?? 0,
        as_fallback: mr.filter((r) => r.route?.includes(FELL_BACK)).length,
      };
    })
    .sort((a, b) => b.cost_eur - a.cost_eur);

  // ---- the dearest requests
  const expensive: InsightExpensive[] = [...reqs]
    .sort((a, b) => b.cost_eur - a.cost_eur)
    .slice(0, TOP_EXPENSIVE)
    .map((r) => ({
      ts: r.ts,
      model: r.model,
      name: name(r.model),
      client: r.client,
      cost_eur: r.cost_eur,
      prompt_tokens: r.prompt_tokens,
      completion_tokens: r.completion_tokens,
      cached_tokens: r.cached_tokens,
      route: r.route,
    }));

  // ---- what did not complete
  const grouped = new Map<string, InsightFailure>();
  for (const f of fails) {
    const k = `${f.model ?? ""}\u0000${f.kind}\u0000${f.status ?? ""}`;
    const g = grouped.get(k);
    if (g) g.count += 1;
    else grouped.set(k, { model: f.model, name: name(f.model), kind: f.kind, status: f.status, count: 1 });
  }
  const refused = fails.filter((f) => f.kind === "budget").length;
  const failures = {
    total: fails.length,
    refused_by_budget: refused,
    upstream: fails.length - refused,
    fallbacks: reqs.filter((r) => r.route?.includes(FELL_BACK)).length,
    items: [...grouped.values()].sort((a, b) => b.count - a.count).slice(0, TOP_FAILURES),
  };

  // ---- spending Mistral reports that did not pass through here
  const external: InsightExternal[] = ["vibe", "api"]
    .map((pool) => ({
      pool,
      seen_eur: sum(rows.filter((r) => r.pool === pool && r.source === "proxy").map((r) => r.cost_eur)),
      external_eur: sum(rows.filter((r) => r.pool === pool && r.source === "sync").map((r) => r.cost_eur)),
    }))
    .filter((e) => e.seen_eur > 0 || e.external_eur > 0);

  return {
    range,
    requests: reqs.length,
    cost_eur: totalCost,
    routing: {
      auto_requests: autoRows.length,
      direct_requests: directRows.length,
      groups,
      auto_cost_eur: sum(autoRows.map((r) => r.cost_eur)),
      reference_model: REFERENCE_MODEL,
      reference_name: names.display(REFERENCE_MODEL),
      reference_cost_eur: refCost,
    },
    cache: {
      prompt_tokens: promptTotal,
      cached_tokens: cachedTotal,
      hit_pct: promptTotal > 0 ? (cachedTotal / promptTotal) * 100 : null,
      saved_eur: savedUsd * prices.fx,
      paid_eur: sum(withPrompt.map((r) => r.cost_eur)),
    },
    router: {
      calls: routerRows.length,
      cost_eur: routerCost,
      share_pct: totalCost > 0 ? (routerCost / totalCost) * 100 : null,
      rated_requests: rated,
    },
    models,
    expensive,
    failures,
    external,
  };
};
