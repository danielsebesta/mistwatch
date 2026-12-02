import { describe, expect, it } from "vitest";
import { parseDigits, promptView, rate } from "../src/classifier.ts";
import type { ChatBody } from "../src/types.ts";

const body = (text: string, extra: Record<string, unknown> = {}): ChatBody => ({
  messages: [{ role: "user", content: text }],
  ...extra,
});
const jsonRes = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
describe("promptView", () => {
  it("returns the last user text with context notes", () => {
    const b: ChatBody = {
      messages: [
        { role: "user", content: "first" },
        { role: "assistant", content: "answer" },
        {
          role: "user",
          content: [
            { type: "text", text: "sec" },
            { type: "text", text: "ond" },
          ],
        },
      ],
    };
    expect(promptView(b)).toBe("sec ond");
    const withTools = body("x".repeat(40), { tools: [{}] });
    expect(promptView(withTools)).toContain("[context: the assistant has tools available]");
    const loop: ChatBody = {
      messages: [
        { role: "user", content: "go" },
        { role: "tool", content: "res" },
      ],
    };
    expect(promptView(loop)).toContain("agentic tool loop");
    const long = {
      messages: Array.from({ length: 12 }, (_, i) => ({ role: i === 11 ? "user" : "assistant", content: `m${i}` })),
    };
    expect(promptView(long)).toContain("long conversation (12 messages)");
  });
  it("truncates by code points without lone surrogates", () => {
    const v = promptView(body("😀".repeat(1900)));
    expect(v).toBe(`${"😀".repeat(1200)}
[...]
${"😀".repeat(600)}`);
    expect(/\p{Cs}/u.test(v)).toBe(false);
    expect(promptView(body("😀".repeat(1800)))).toBe("😀".repeat(1800));
  });
  it("truncates very long prompts keeping head and tail", () => {
    const v = promptView(body(`${"a".repeat(1200)}MID${"z".repeat(700)}`));
    expect(v).toContain("[...]");
    expect(v.startsWith("a".repeat(100))).toBe(true);
    expect(v.endsWith("z".repeat(100))).toBe(true);
    expect(v.length).toBe(1200 + 7 + 600);
  });
});
describe("rate", () => {
  it("parses the difficulty and reports usage tokens", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return jsonRes({
        choices: [{ message: { content: '{"difficulty": 7}' } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      });
    };
    const b = body("unique prompt alpha for the classifier test");
    expect(await rate(mockFetch, "https://x", "k", b, "m", 1)).toEqual([7, 5, 3]);
    expect(calls).toBe(1);
  });
  it("hits the API once then serves the cache", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return jsonRes({
        choices: [{ message: { content: '{"difficulty": 8}' } }],
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      });
    };
    const b = body("unique prompt bravo for the classifier test");
    expect(await rate(mockFetch, "https://x", "k", b, "m", 1)).toEqual([8, 9, 4]);
    expect(await rate(mockFetch, "https://x", "k", b, "m", 1)).toEqual([8, 0, 0]);
    expect(calls).toBe(1);
  });
  it("rates a prompt once per agent loop, however many turns the loop takes", async () => {
    let calls = 0;
    const mockFetch: typeof fetch = async () => {
      calls += 1;
      return jsonRes({
        choices: [{ message: { content: '{"difficulty": 9}' } }],
        usage: { prompt_tokens: 5, completion_tokens: 3 },
      });
    };
    const tools = [{ type: "function", function: { name: "read_file" } }];
    const turn = (n: number): ChatBody => {
      const messages: Record<string, unknown>[] = [{ role: "user", content: "unique prompt loop for the cache test" }];
      for (let i = 0; i < n; i++)
        messages.push(
          { role: "assistant", tool_calls: [{ id: `c${i}`, function: { name: `tool_${i}`, arguments: "{}" } }] },
          { role: "tool", tool_call_id: `c${i}`, content: "x".repeat(100 * (i + 1)) },
        );
      return { model: "auto", messages, tools };
    };
    await rate(mockFetch, "https://x", "k", turn(0), "m", 1);
    for (const n of [1, 2, 3, 6]) await rate(mockFetch, "https://x", "k", turn(n), "m", 1);
    // the first turn has no tool output yet, the later ones share one rating
    expect(calls).toBe(2);
  });
  it("returns null on upstream errors and bad payloads", async () => {
    const boom: typeof fetch = () => Promise.reject(new Error("boom"));
    expect(await rate(boom, "https://x", "k", body("unique charlie prompt"), "m", 1)).toBeNull();
    const badStatus: typeof fetch = async () => new Response("no", { status: 500 });
    expect(await rate(badStatus, "https://x", "k", body("unique delta prompt"), "m", 1)).toBeNull();
    const noScore: typeof fetch = async () => jsonRes({ choices: [{ message: { content: "not json" } }] });
    expect(await rate(noScore, "https://x", "k", body("unique echo prompt"), "m", 1)).toBeNull();
    const empty: typeof fetch = async () => jsonRes({ choices: [] });
    expect(await rate(empty, "https://x", "k", body("unique foxtrot prompt"), "m", 1)).toBeNull();
  });
});
describe("rate hardening", () => {
  it("parses non-ascii decimal digits as integer digits", async () => {
    const reply =
      (s: string): typeof fetch =>
      async () =>
        jsonRes({ choices: [{ message: { content: `{"difficulty": ${s}}` } }] });
    const cp = String.fromCodePoint;
    expect((await rate(reply(cp(0x663)), "https://x", "k", body("digit prompt arabic"), "m", 1))?.[0]).toBe(3);
    expect((await rate(reply(cp(0x1d7d5)), "https://x", "k", body("digit prompt math"), "m", 1))?.[0]).toBe(7);
    expect((await rate(reply(cp(0xff18, 0xff19)), "https://x", "k", body("digit prompt wide"), "m", 1))?.[0]).toBe(20);
    expect((await rate(reply(cp(0xff12, 0xff10)), "https://x", "k", body("digit prompt twenty"), "m", 1))?.[0]).toBe(
      20,
    );
    expect((await rate(reply(cp(0xff14)), "https://x", "k", body("digit prompt four"), "m", 1))?.[0]).toBe(4);
  });
  it("never follows redirects and treats 3xx as failure", async () => {
    let init: RequestInit | undefined;
    const redirecting: typeof fetch = async (_u, i) => {
      init = i;
      return new Response(null, { status: 307, headers: { location: "https://evil.example/" } });
    };
    expect(await rate(redirecting, "https://x", "k", body("unique redirect prompt"), "m", 1)).toBeNull();
    expect(init?.redirect).toBe("manual");
  });
});
describe("parseDigits", () => {
  it("decodes every Nd block as 0-9, including adjacent blocks", () => {
    const nd = /^\p{Nd}$/u;
    const bad: number[] = [];
    let run = 0;
    for (let c = 0; c <= 0x1ffff; c++) {
      if (c >= 0xd800 && c <= 0xdfff) continue;
      const ch = String.fromCodePoint(c);
      if (!nd.test(ch)) {
        if (run % 10 !== 0) bad.push(c);
        run = 0;
        continue;
      }
      if (parseDigits(ch) !== run % 10) bad.push(c);
      run++;
    }
    expect(bad).toEqual([]);
    expect(parseDigits("\u{116DA}")).toBe(0);
    expect(parseDigits("\u{116DB}")).toBe(1);
  });
  it("agrees with Intl numbering systems", () => {
    for (const sys of Intl.supportedValuesOf("numberingSystem")) {
      const f = new Intl.NumberFormat(`en-u-nu-${sys}`, { useGrouping: false });
      const digits = Array.from({ length: 10 }, (_, i) => f.format(i));
      if (!digits.every((d) => /^\p{Nd}$/u.test(d))) continue;
      expect(digits.map((d) => parseDigits(d))).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    }
  });
});
describe("promptView project context", () => {
  it("shows the project instructions, tool names and recent tool calls to the tiny model", () => {
    const b: ChatBody = {
      tools: [
        { type: "function", function: { name: "read_file" } },
        { type: "function", function: { name: "bash" } },
      ],
      messages: [
        {
          role: "system",
          content: `You are an agent.\n\nContents of AGENTS.md:\nUse pnpm. The monorepo has 40 packages.`,
        },
        { role: "user", content: "fix it" },
        {
          role: "assistant",
          content: "",
          tool_calls: [{ id: "1", type: "function", function: { name: "read_file" } }],
        },
        { role: "tool", content: "x".repeat(500) },
      ],
    };
    const v = promptView(b);
    expect(v).toContain("fix it");
    expect(v).toContain("tools available (read_file, bash)");
    expect(v).toContain("recent tool calls: read_file");
    expect(v).toContain("about 500 characters of tool output");
    expect(v).toContain("[project instructions]");
    expect(v).toContain("The monorepo has 40 packages.");
  });
  it("adds nothing without a system prompt", () => {
    expect(promptView(body("hello"))).toBe("hello");
  });
});
