import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { FELL_BACK, insights } from "../src/insights.ts";
import { createModelNames } from "../src/modelnames.ts";
import { createPriceBook } from "../src/pricing.ts";
import type { LedgerInsert } from "../src/types.ts";
import { close, must } from "./helpers.ts";

const NOW = 1_800_000_000;
const setup = () => {
  const db = openDb(":memory:");
  const add = (o: Partial<LedgerInsert> & { cost_eur: number }): void =>
    db.addLedger({
      ts: NOW - 3600,
      account: "a",
      pool: "vibe",
      client: "cli",
      endpoint: "/v1/chat/completions",
      source: "proxy",
      ...o,
    });
  return { db, add, prices: createPriceBook(1), names: createModelNames(db) };
};

describe("insights", () => {
  it("groups auto requests by level and counts side calls and your own picks apart", () => {
    const { db, add, prices, names } = setup();
    add({ model: "mistral-small-2603", cost_eur: 0.01, route: "level 1, score 3" });
    add({ model: "mistral-small-2603", cost_eur: 0.01, route: "level 1, score 2" });
    add({ model: "mistral-large-4-0", cost_eur: 0.2, route: "level 3, score 9, rated 12" });
    add({ model: "zai-glm-5-3-flash", cost_eur: 0.001, route: "side call: title_generation" });
    add({ model: "mistral-medium-latest", cost_eur: 0.05 });
    const r = insights(db, prices, names, "7d", NOW);
    expect(r.routing.groups.map((g) => [g.key, g.requests])).toEqual([
      ["level-1", 2],
      ["level-3", 1],
      ["side", 1],
      ["direct", 1],
    ]);
    expect(r.routing.auto_requests).toBe(4);
    expect(r.routing.direct_requests).toBe(1);
    expect(must(r.routing.groups[0]).models[0]?.requests).toBe(2);
    expect(r.requests).toBe(5);
  });
  it("prices the same auto tokens on the reference model", () => {
    const { db, add, prices, names } = setup();
    add({
      model: "mistral-small-2603",
      cost_eur: 0.0001,
      prompt_tokens: 1_000_000,
      completion_tokens: 0,
      route: "level 1, score 3",
    });
    const r = insights(db, prices, names, "7d", NOW);
    // 1M prompt tokens on Mistral Large 4 at $0.70 per million, exchange rate 1
    close(r.routing.reference_cost_eur, 0.7);
    close(r.routing.auto_cost_eur, 0.0001);
  });
  it("works out what the cache saved from the two prices", () => {
    const { db, add, prices, names } = setup();
    // DeepSeek: $0.30 per million, $0.007 cached. 1M prompt tokens, 900k of them cached.
    add({
      model: "deepseek-v4-1-flash-1017",
      cost_eur: 0.1,
      prompt_tokens: 1_000_000,
      cached_tokens: 900_000,
      completion_tokens: 0,
    });
    const r = insights(db, prices, names, "7d", NOW);
    expect(r.cache.hit_pct).toBe(90);
    close(r.cache.saved_eur, (900_000 * (0.3 - 0.007)) / 1e6);
    close(r.cache.paid_eur, 0.1);
  });
  it("counts the router's rating calls apart from requests", () => {
    const { db, add, prices, names } = setup();
    add({
      model: "mistral-large-4-0",
      cost_eur: 0.9,
      prompt_tokens: 10,
      completion_tokens: 1,
      route: "level 3, score 9",
    });
    add({
      model: "ministral-3b-latest",
      client: "(router)",
      endpoint: "router",
      cost_eur: 0.1,
      prompt_tokens: 500,
      completion_tokens: 9,
      route: "rating the prompt",
    });
    const r = insights(db, prices, names, "7d", NOW);
    expect(r.requests).toBe(1);
    expect(r.router).toMatchObject({ calls: 1, rated_requests: 1 });
    close(r.router.cost_eur, 0.1);
    close(must(r.router.share_pct), 10);
  });
  it("gives first-token percentiles and speed per model, from streamed requests only", () => {
    const { db, add, prices, names } = setup();
    for (const ttft of [100, 200, 300, 400, 5000])
      add({
        model: "m1",
        cost_eur: 0.01,
        prompt_tokens: 100,
        completion_tokens: 100,
        latency_ms: ttft + 1000,
        ttft_ms: ttft,
      });
    add({ model: "m1", cost_eur: 0.01, prompt_tokens: 100, completion_tokens: 100, latency_ms: 900 });
    const m = must(insights(db, prices, names, "7d", NOW).models[0]);
    expect(m.requests).toBe(6);
    expect(m.ttft_p50_ms).toBe(300);
    expect(m.ttft_p95_ms).toBe(5000);
    // 100 tokens in 1 s each time
    expect(m.tok_s_p50).toBe(100);
    close(m.avg_cost_eur, 0.01);
    expect(m.avg_prompt_tokens).toBe(100);
  });
  it("lists the dearest requests first, and the failures and fallbacks", () => {
    const { db, add, prices, names } = setup();
    add({ model: "m1", cost_eur: 0.5, prompt_tokens: 900_000, route: `level 2, score 5${FELL_BACK}m0` });
    add({ model: "m1", cost_eur: 0.1 });
    db.addFailure({ ts: NOW - 60, kind: "http", status: 503, model: "m0" });
    db.addFailure({ ts: NOW - 50, kind: "http", status: 503, model: "m0" });
    db.addFailure({ ts: NOW - 40, kind: "budget", status: 429 });
    const r = insights(db, prices, names, "7d", NOW);
    expect(r.expensive.map((e) => e.cost_eur)).toEqual([0.5, 0.1]);
    expect(r.failures).toMatchObject({ total: 3, refused_by_budget: 1, upstream: 2, fallbacks: 1 });
    expect(r.failures.items[0]).toMatchObject({ model: "m0", kind: "http", status: 503, count: 2 });
    expect(must(r.models.find((m) => m.model === "m1")).as_fallback).toBe(1);
  });
  it("shows what Mistral reports beyond what the proxy saw, inside the range only", () => {
    const { db, add, prices, names } = setup();
    add({ model: "m1", cost_eur: 3 });
    add({ model: null, client: "(external)", endpoint: "sync", source: "sync", cost_eur: 1 });
    add({ model: "m1", cost_eur: 100, ts: NOW - 40 * 86400 });
    const r = insights(db, prices, names, "7d", NOW);
    expect(r.external).toEqual([{ pool: "vibe", seen_eur: 3, external_eur: 1 }]);
    expect(() => insights(db, prices, names, "1y" as never, NOW)).toThrow("unknown range");
  });
});
