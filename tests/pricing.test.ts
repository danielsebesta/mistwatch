import { describe, expect, it } from "vitest";
import { createPriceBook, FALLBACK } from "../src/pricing.ts";

describe("price overrides", () => {
  it("an override for an alias name wins over the alias target", () => {
    const pb = createPriceBook(1, { "mistral-small-latest": { input: 9, output: 10 } });
    expect(pb.lookup("mistral-small-latest")).toEqual([{ input: 9, output: 10, cached: null }, true]);
    expect(pb.lookup("Mistral-Small-4")[0].input).toBe(0.15);
  });
  it("aliases still resolve without an override", () => {
    expect(createPriceBook(1).lookup("mistral-small-latest")[0].input).toBe(0.15);
  });
});

describe("price lookup with prototype-named models", () => {
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty"])("%s falls back as an unknown model", (name) => {
    const pb = createPriceBook(1);
    expect(pb.lookup(name)).toEqual([FALLBACK, false]);
    const [eur, exact] = pb.costEur(name, 1000, 100);
    expect(exact).toBe(false);
    expect(eur).toBeCloseTo((1000 * FALLBACK.input + 100 * FALLBACK.output) / 1e6, 12);
  });
  it("accepts overrides named like prototype members", () => {
    const overrides = JSON.parse('{"__proto__":{"input":1,"output":2},"constructor":{"input":3,"output":4}}');
    const pb = createPriceBook(1, overrides);
    expect(pb.lookup("__proto__")).toEqual([{ input: 1, output: 2, cached: null }, true]);
    expect(pb.lookup("constructor")[0].input).toBe(3);
  });
});

// The ids Mistral listed on 2 December 2026 that are billed by the token.
const LISTED = `
codestral-2508 codestral-embed codestral-embed-2505 codestral-latest
deepseek-v4-1-flash-1017 glm-5-2 glm-5-latest magistral-medium-latest
magistral-small-latest ministral-14b-2512 ministral-14b-latest ministral-3b-2512
ministral-3b-latest ministral-8b-2512 ministral-8b-latest mistral-code-fim-latest
mistral-code-latest mistral-embed mistral-embed-2312 mistral-large-2512
mistral-large-4 mistral-large-4-0 mistral-large-latest mistral-medium
mistral-medium-2604 mistral-medium-3 mistral-medium-3-5 mistral-medium-3.5
mistral-medium-latest mistral-moderation-2603 mistral-small-2603 mistral-small-latest
mistral-vibe-cli-fast mistral-vibe-cli-latest mistral-vibe-cli-with-tools voxtral-small-2507
voxtral-small-latest zai-glm-5 zai-glm-5-2 zai-glm-5-3
zai-glm-5-3-flash zai-glm-5-3-flash-vibe-free zai-glm-5-4 zai-glm-latest
glm-5-latest-short
`
  .trim()
  .split(/\s+/);

describe("prices of the listed models", () => {
  it.each(LISTED)("%s has its own price", (model) => {
    expect(createPriceBook(1).lookup(model)[1]).toBe(true);
  });
  it("aliases are billed as the model behind them", () => {
    const pb = createPriceBook(1);
    expect(pb.lookup("magistral-medium-latest")[0]).toEqual(pb.lookup("mistral-medium-3-5")[0]);
    expect(pb.lookup("glm-5-latest")[0]).toEqual(pb.lookup("zai-glm-5-3")[0]);
    expect(pb.lookup("mistral-code-latest")[0]).toEqual(pb.lookup("codestral")[0]);
  });
});
