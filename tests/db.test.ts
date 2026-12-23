import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { openDb } from "../src/db.ts";
import { close } from "./helpers.ts";

describe("db", () => {
  it("adds the route column to a ledger made before it", () => {
    const dir = mkdtempSync(join(tmpdir(), "mw-db-"));
    try {
      const path = join(dir, "old.db");
      const old = new DatabaseSync(path);
      old.exec(
        "CREATE TABLE ledger(id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, account TEXT NOT NULL, pool TEXT NOT NULL, client TEXT, model TEXT, endpoint TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cached_tokens INTEGER, cost_eur REAL NOT NULL, source TEXT NOT NULL, estimated INTEGER DEFAULT 0, status INTEGER, latency_ms INTEGER)",
      );
      old.exec("INSERT INTO ledger(ts,account,pool,cost_eur,source) VALUES(1,'a','vibe',0.5,'proxy')");
      old.close();
      const db = openDb(path);
      db.addLedger({
        ts: 2,
        account: "a",
        pool: "vibe",
        cost_eur: 0.1,
        source: "proxy",
        route: "level 3, score 9",
        ttft_ms: 120,
      });
      expect(db.recent(5).map((r) => [r.route, r.ttft_ms])).toEqual([
        ["level 3, score 9", 120],
        [null, null],
      ]);
      db.close();
      openDb(path).close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("adds the weekly limit column to snapshots made before it", () => {
    const dir = mkdtempSync(join(tmpdir(), "mw-db-"));
    try {
      const path = join(dir, "old.db");
      const old = new DatabaseSync(path);
      old.exec(
        "CREATE TABLE snapshots(id INTEGER PRIMARY KEY AUTOINCREMENT, ts REAL NOT NULL, account TEXT NOT NULL, pool TEXT NOT NULL, used_eur REAL NOT NULL, initial_eur REAL NOT NULL, reset_at REAL NOT NULL, currency TEXT)",
      );
      old.exec("INSERT INTO snapshots(ts,account,pool,used_eur,initial_eur,reset_at) VALUES(1,'a','vibe',5,255,500)");
      old.close();
      const db = openDb(path);
      expect(db.latestSnapshot("a", "vibe")).toMatchObject({ initial_eur: 255, plan_week: null });
      const plan_week = { pct: 25, amount: null, resets_at: 400 };
      db.addSnapshot({
        ts: 2,
        account: "a",
        pool: "vibe",
        used_eur: 6,
        initial_eur: 255,
        reset_at: 500,
        currency: "EUR",
        plan_week,
      });
      expect(db.latestSnapshot("a", "vibe")?.plan_week).toEqual(plan_week);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it("snapshots roundtrip and pick the latest", () => {
    const db = openDb(":memory:");
    db.addSnapshot({
      ts: 100,
      account: "a",
      pool: "vibe",
      used_eur: 1,
      initial_eur: 10,
      reset_at: 500,
      currency: "EUR",
    });
    db.addSnapshot({
      ts: 200,
      account: "a",
      pool: "vibe",
      used_eur: 2,
      initial_eur: 10,
      reset_at: 500,
      currency: null,
    });
    const s = db.latestSnapshot("a", "vibe");
    expect(s?.used_eur).toBe(2);
    expect(s?.currency).toBeNull();
    expect(db.latestSnapshot("a", "api")).toBeNull();
  });
  it("ledger, costBetween and rowsSince honour bounds and filters", () => {
    const db = openDb(":memory:");
    db.addLedger({ ts: 10, account: "a", pool: "vibe", cost_eur: 1, source: "proxy" });
    db.addLedger({ ts: 20, account: "a", pool: "vibe", cost_eur: 2, source: "sync" });
    db.addLedger({ ts: 30, account: "b", pool: "vibe", cost_eur: 4, source: "proxy" });
    close(db.costBetween("a", "vibe", 0), 3);
    close(db.costBetween("a", "vibe", 10), 2);
    close(db.costBetween("a", "vibe", 10, { inclusive: true }), 3);
    close(db.costBetween("a", "vibe", 0, { upto: 15 }), 1);
    close(db.costBetween("a", "vibe", 0, { source: "proxy" }), 1);
    close(db.costBetween(["a", "b"], "vibe", 0), 7);
    expect(db.rowsSince("a", "vibe", 15)).toEqual([[20, 2]]);
  });
  it("usageRows, recent and byClientSince expose typed rows", () => {
    const db = openDb(":memory:");
    db.addLedger({
      ts: 10,
      account: "a",
      pool: "vibe",
      client: "c1",
      model: "m",
      endpoint: "e",
      cost_eur: 1,
      source: "proxy",
      prompt_tokens: 5,
    });
    db.addLedger({
      ts: 20,
      account: "b",
      pool: "api",
      client: null,
      model: null,
      endpoint: "e",
      cost_eur: 2,
      source: "sync",
    });
    const rows = db.usageRows(0, 30);
    expect(rows.length).toBe(2);
    expect(rows[0]?.model).toBe("m");
    expect(rows[1]?.model).toBeNull();
    const rec = db.recent(10);
    expect(rec[0]?.ts).toBe(20);
    expect(rec[1]?.prompt_tokens).toBe(5);
    const bc = db.byClientSince(0);
    expect(bc).toEqual([{ client: "c1", account: "a", pool: "vibe", n: 1, cost_eur: 1 }]);
  });
  it("links drive canonical and members", () => {
    const db = openDb(":memory:");
    expect(db.canonical("b")).toBe("b");
    db.links.set("c", "a");
    db.links.set("b", "a");
    expect(db.canonical("b")).toBe("a");
    expect(db.members("b")).toEqual(["a", "b", "c"]);
    expect(db.members("a")).toEqual(["a", "b", "c"]);
  });
  it("meta stores and overwrites", () => {
    const db = openDb(":memory:");
    expect(db.getMeta("k")).toBeNull();
    db.setMeta("k", "1");
    db.setMeta("k", "2");
    expect(db.getMeta("k")).toBe("2");
  });
  it("tx commits, nests and rolls back on error", () => {
    const db = openDb(":memory:");
    db.tx(() => db.setMeta("k", "1"));
    expect(db.getMeta("k")).toBe("1");
    db.tx(() => {
      db.setMeta("a", "1");
      db.tx(() => db.setMeta("b", "2"));
    });
    expect(db.getMeta("a")).toBe("1");
    expect(db.getMeta("b")).toBe("2");
    expect(() =>
      db.tx(() => {
        db.setMeta("k", "2");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.getMeta("k")).toBe("1");
    expect(() =>
      db.tx(() => {
        db.setMeta("x", "outer");
        db.tx(() => {
          db.setMeta("y", "inner");
          throw new Error("inner");
        });
      }),
    ).toThrow("inner");
    expect(db.getMeta("x")).toBeNull();
    expect(db.getMeta("y")).toBeNull();
  });
  it("sumCost adds up a range without loading rows", () => {
    const db = openDb(":memory:");
    db.addLedger({ ts: 10, account: "a", pool: "vibe", cost_eur: 1, source: "proxy" });
    db.addLedger({ ts: 20, account: "b", pool: "api", cost_eur: 2, source: "sync" });
    db.addLedger({ ts: 30, account: "a", pool: "vibe", cost_eur: 4, source: "proxy" });
    close(db.sumCost(0, 100), 7);
    close(db.sumCost(10, 30), 3);
    close(db.sumCost(40, 50), 0);
  });
  it("orders members by code point, not UTF-16 unit", () => {
    const db = openDb(":memory:");
    db.links = new Map([
      ["\u{1F600}", "a"],
      ["�", "a"],
    ]);
    expect(db.members("a")).toEqual(["a", "�", "\u{1F600}"]);
  });
  it("resolves chained links to the root", () => {
    const db = openDb(":memory:");
    db.links = new Map([
      ["b", "a"],
      ["a", "c"],
    ]);
    expect(db.canonical("b")).toBe("c");
    expect(db.members("b")).toEqual(["c", "a", "b"]);
  });
  it("tx keeps protecting later transactions when BEGIN fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "mw-tx-"));
    const path = join(dir, "t.db");
    const db = openDb(path);
    const other = openDb(path);
    db.conn.exec("PRAGMA busy_timeout=0");
    other.conn.exec("BEGIN IMMEDIATE");
    expect(() => db.tx(() => db.setMeta("x", "1"))).toThrow();
    other.conn.exec("ROLLBACK");
    expect(() =>
      db.tx(() => {
        db.setMeta("x", "1");
        throw new Error("boom");
      }),
    ).toThrow("boom");
    expect(db.getMeta("x")).toBeNull();
    db.close();
    other.close();
    rmSync(dir, { recursive: true, force: true });
  });
});
