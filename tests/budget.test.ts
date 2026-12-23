import { describe, expect, it } from "vitest";
import {
  BOOST_HOURS,
  type BudgetEngine,
  boostInfo,
  createBudgetEngine,
  DAY,
  planWeekOf,
  poolBlockedBy,
  poolRetryAt,
  poolRoom,
  roundTo,
  startBoost,
} from "../src/budget.ts";
import { defaultLimits } from "../src/config.ts";
import { type DB, openDb } from "../src/db.ts";
import { createPriceBook } from "../src/pricing.ts";
import type { Limits, PlanWeek, PoolStatus } from "../src/types.ts";
import { close, must } from "./helpers.ts";

const now0 = () => Date.UTC(2026, 11, 1, 12) / 1000;
const mk = (initial = 127.5, used = 0, daysLeft = 30, lim: Partial<Limits> = {}): [DB, BudgetEngine, number] => {
  const db = openDb(":memory:");
  // fixed, so the start of the period (one month before the reset) does not move with the calendar
  const now = now0();
  db.addSnapshot({
    ts: now,
    account: "a",
    pool: "vibe",
    used_eur: used,
    initial_eur: initial,
    reset_at: now + daysLeft * DAY,
    currency: "EUR",
  });
  return [db, createBudgetEngine(db, { ...defaultLimits(), ...lim }), now];
};
const win = (s: PoolStatus, name: string) => must(s.windows[name]);
describe("budget pacing", () => {
  it("fair share at an even pace", () => {
    const [, eng, now] = mk();
    const s = must(eng.status("a", "vibe", now));
    expect(Math.abs(win(s, "day").cap - (127.5 / 31) * 1.5)).toBeLessThan(0.05);
    expect(poolRoom(s)).toBeGreaterThan(0);
    expect(poolBlockedBy(s)).toBeNull();
  });
  it("unspent budget raises limits over time", () => {
    const [, e1, n1] = mk(127.5, 0, 30);
    const [, e2, n2] = mk(127.5, 0, 15);
    expect(win(must(e2.status("a", "vibe", n2)), "day").cap).toBeGreaterThan(
      1.8 * win(must(e1.status("a", "vibe", n1)), "day").cap,
    );
  });
  it("window blocks then frees as spend rolls off", () => {
    const [db, eng, now] = mk();
    const cap = win(must(eng.status("a", "vibe", now)), "5h").cap;
    db.addLedger({ ts: now - 60, account: "a", pool: "vibe", cost_eur: cap + 1, source: "proxy" });
    const s = must(eng.status("a", "vibe", now));
    expect(poolBlockedBy(s)).toBe("5h");
    const retry = must(poolRetryAt(s));
    expect(retry).toBeGreaterThan(now);
    expect(retry).toBeLessThanOrEqual(now + (5 / 24) * DAY + 5);
    const later = must(eng.status("a", "vibe", now + (5 / 24) * DAY + 10));
    expect(win(later, "5h").room).toBeGreaterThan(0);
  });
  it("monthly hard cap on an exhausted pool", () => {
    const [, eng, now] = mk(127.5, 127.5);
    const s = must(eng.status("a", "vibe", now));
    expect(poolBlockedBy(s)).toBe("month");
    expect(poolRetryAt(s)).toBe(s.reset_at);
  });
  it("reserve blocks before zero", () => {
    const [, eng, now] = mk(127.5, 127.5 * 0.98, 30, { reserve_pct: 3.0 });
    expect(must(eng.status("a", "vibe", now)).month_room).toBeLessThan(0);
  });
  it("inflight reservations reduce room", () => {
    const [, eng, now] = mk();
    const before = poolRoom(must(eng.status("a", "vibe", now)));
    eng.tryReserve("a", "vibe", 1.0, 10);
    close(before - poolRoom(must(eng.status("a", "vibe", now))), 1.0);
  });
  it("starts the windows empty after the monthly reset", () => {
    const db = openDb(":memory:");
    const eng = createBudgetEngine(db, defaultLimits());
    const reset = Date.UTC(2026, 11, 1) / 1000;
    const now = reset + 6 * 3600;
    db.addLedger({ ts: reset - 60, account: "a", pool: "vibe", cost_eur: 100, source: "proxy" });
    db.addLedger({ ts: reset + 60, account: "a", pool: "vibe", cost_eur: 1, source: "proxy" });
    const snap = (ts: number, resetAt: number, used: number): void =>
      db.addSnapshot({
        ts,
        account: "a",
        pool: "vibe",
        used_eur: used,
        initial_eur: 127.5,
        reset_at: resetAt,
        currency: "EUR",
      });
    // not synced since the reset, then synced into the new period: same answer
    snap(reset - 3600, reset, 20);
    for (const synced of [false, true]) {
      if (synced) snap(now, Date.UTC(2027, 0, 1) / 1000, 1);
      const s = must(eng.status("a", "vibe", now));
      expect(win(s, "week").spent).toBe(1);
      expect(win(s, "day").spent).toBe(1);
      expect(poolBlockedBy(s)).toBeNull();
    }
  });
  it("never asks to wait past the reset", () => {
    const [db, eng, now] = mk(127.5, 0, 2);
    db.addLedger({ ts: now - 60, account: "a", pool: "vibe", cost_eur: 120, source: "proxy" });
    const s = must(eng.status("a", "vibe", now));
    expect(poolBlockedBy(s)).not.toBeNull();
    expect(must(poolRetryAt(s))).toBeLessThanOrEqual(s.reset_at + 1);
  });
  it("honours an explicit now of 0", () => {
    const [, eng, now] = mk();
    const s = must(eng.status("a", "vibe", 0));
    close(s.snapshot_age_s, -now);
    expect(must(s.windows.week).spent).toBe(0);
  });
});
describe("Mistral's weekly limit", () => {
  const withWeek = (plan_week: PlanWeek | null): [DB, BudgetEngine, number] => {
    const [db, eng, now] = mk(255, 50);
    db.addSnapshot({
      ts: now,
      account: "w",
      pool: "vibe",
      used_eur: 50,
      initial_eur: 255,
      reset_at: now + 20 * DAY,
      currency: "EUR",
      plan_week,
    });
    return [db, eng, now];
  };
  it("is absent while Mistral reports none", () => {
    const [, eng, now] = withWeek(null);
    const s = must(eng.status("w", "vibe", now));
    expect(s.plan_week).toBeNull();
    expect(Object.keys(s.windows)).toEqual(["5h", "day", "week"]);
    expect(planWeekOf([s])).toBeNull();
  });
  it("counts spending since the snapshot and blocks until its reset", () => {
    const [db, eng, now] = withWeek({ pct: 90, amount: 60, resets_at: now0() + 2 * DAY });
    expect(win(must(eng.status("w", "vibe", now)), "plan_week").room).toBeCloseTo(6);
    db.addLedger({ ts: now + 60, account: "w", pool: "vibe", cost_eur: 6.1, source: "proxy" });
    const s = must(eng.status("w", "vibe", now + 120));
    expect(poolRoom(s)).toBeLessThanOrEqual(0);
    expect(must(s.plan_week).pct).toBeGreaterThan(100);
    expect(win(s, "plan_week").retry_at).toBe(now + 2 * DAY);
  });
  it("starts again at its reset without waiting for a sync", () => {
    const [db, eng, now] = withWeek({ pct: 100, amount: 60, resets_at: now0() + DAY });
    expect(poolBlockedBy(must(eng.status("w", "vibe", now)))).toBe("plan_week");
    expect(poolRetryAt(must(eng.status("w", "vibe", now)))).toBe(now + DAY);
    db.addLedger({ ts: now + DAY + 60, account: "w", pool: "vibe", cost_eur: 3, source: "proxy" });
    const s = must(eng.status("w", "vibe", now + DAY + 120));
    expect(s.plan_week).toEqual({ pct: 5, resets_at: null });
    expect(poolBlockedBy(s)).toBeNull();
  });
  it("stops only at 100 % when Mistral gives no amount", () => {
    const [, open, now] = withWeek({ pct: 99, amount: null, resets_at: now0() + DAY });
    expect(poolBlockedBy(must(open.status("w", "vibe", now)))).toBeNull();
    const [, spent] = withWeek({ pct: 100, amount: null, resets_at: now0() + DAY });
    expect(poolBlockedBy(must(spent.status("w", "vibe", now)))).toBe("plan_week");
    expect(poolRetryAt(must(spent.status("w", "vibe", now)))).toBe(now + DAY);
  });
  it("adds up budgets by size, one without a weekly limit by its month", () => {
    const [db, eng, now] = withWeek({ pct: 100, amount: 60, resets_at: now0() + DAY });
    const add = (used: number) =>
      db.addSnapshot({
        ts: now,
        account: "free",
        pool: "vibe",
        used_eur: used,
        initial_eur: 85,
        reset_at: now + 20 * DAY,
        currency: "EUR",
      });
    add(17);
    const both = () => planWeekOf([must(eng.status("w", "vibe", now)), must(eng.status("free", "vibe", now))]);
    expect(both()).toEqual({ pct: 80, resets_at: now + DAY });
  });
});
describe("pricing", () => {
  it("costs, aliases and fallback", () => {
    const pb = createPriceBook(1.0);
    const [c1, exact1] = pb.costEur("mistral-large-4-0", 1_000_000, 1_000_000);
    expect(exact1).toBe(true);
    close(c1, 2.8);
    const [, exact2] = pb.costEur("mistral-vibe-cli-latest", 1000, 1000);
    expect(exact2).toBe(true);
    const [, exact3] = pb.costEur("something-new", 10, 10);
    expect(exact3).toBe(false);
  });
  it("roundTo rounds half to even on the exact binary value", () => {
    expect(roundTo(5e-5, 4)).toBe(0.0001);
    expect(roundTo(0.00025, 4)).toBe(0.0003);
    expect(roundTo(0.015, 2)).toBe(0.01);
    expect(roundTo(0.5, 0)).toBe(0);
    expect(roundTo(2.5, 0)).toBe(2);
    expect(roundTo(1.5, 0)).toBe(2);
    expect(roundTo(-2.675, 2)).toBe(-2.67);
    expect(roundTo(1234.56789, 4)).toBe(1234.5679);
    expect(Object.is(roundTo(-0.00001, 4), -0)).toBe(true);
    expect(Object.is(roundTo(-0, 4), -0)).toBe(true);
    expect(roundTo(Number.POSITIVE_INFINITY, 4)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("boost", () => {
  it("lifts the 5h window but still stops at the month budget", () => {
    const [db, eng, now] = mk();
    const cap = win(must(eng.status("a", "vibe", now)), "5h").cap;
    db.addLedger({ ts: now - 60, account: "a", pool: "vibe", cost_eur: cap + 1, source: "proxy" });
    expect(poolBlockedBy(must(eng.status("a", "vibe", now)))).toBe("5h");
    startBoost(db, now);
    const s = must(eng.status("a", "vibe", now));
    expect(poolBlockedBy(s)).toBeNull();
    expect(poolRoom(s)).toBeGreaterThan(cap);
    expect(poolRoom(s)).toBeLessThanOrEqual(s.month_room);
  });
  it("does not lift the week window or an exhausted month", () => {
    const [db, eng, now] = mk(127.5, 127.5);
    startBoost(db, now);
    expect(poolBlockedBy(must(eng.status("a", "vibe", now)))).toBe("month");
    const [db2, eng2, n2] = mk();
    const weekCap = win(must(eng2.status("a", "vibe", n2)), "week").cap;
    db2.addLedger({ ts: n2 - 60, account: "a", pool: "vibe", cost_eur: weekCap + 1, source: "proxy" });
    startBoost(db2, n2);
    expect(poolBlockedBy(must(eng2.status("a", "vibe", n2)))).toBe("week");
  });
  it("lasts BOOST_HOURS, then the windows apply again", () => {
    const [db, eng, now] = mk();
    const cap = win(must(eng.status("a", "vibe", now)), "5h").cap;
    startBoost(db, now);
    expect(boostInfo(db, now + 60).active).toBe(true);
    const after = now + BOOST_HOURS * 3600 + 1;
    expect(boostInfo(db, after).active).toBe(false);
    db.addLedger({ ts: after - 60, account: "a", pool: "vibe", cost_eur: cap + 1, source: "proxy" });
    expect(poolBlockedBy(must(eng.status("a", "vibe", after)))).toBe("5h");
  });
  it("can be started once per local day", () => {
    const [db, , now] = mk();
    expect(boostInfo(db, now).available).toBe(true);
    startBoost(db, now);
    expect(() => startBoost(db, now + 10)).toThrow(RangeError);
    const afterEnd = now + BOOST_HOURS * 3600 + 5;
    const sameDay = new Date(afterEnd * 1000).toDateString() === new Date(now * 1000).toDateString();
    expect(boostInfo(db, afterEnd).available).toBe(!sameDay);
    expect(boostInfo(db, now + 26 * 3600).available).toBe(true);
  });
});
