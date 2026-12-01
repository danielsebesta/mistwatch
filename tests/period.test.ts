import { describe, expect, it } from "vitest";
import { periodElapsed, periodStart } from "../shared/period.ts";

const utc = (y: number, m: number, d: number): number => Date.UTC(y, m - 1, d) / 1000;
describe("budget period", () => {
  it("starts one calendar month before the reset", () => {
    expect(periodStart(utc(2027, 1, 1))).toBe(utc(2026, 12, 1));
    expect(periodStart(utc(2027, 3, 31))).toBe(utc(2027, 2, 28));
  });
  it("measures progress against the real length of the month", () => {
    // half a day into a 31 day and a 28 day month
    expect(periodElapsed(utc(2027, 1, 1), 30.5)).toBeCloseTo(0.5 / 31, 10);
    expect(periodElapsed(utc(2027, 3, 1), 27.5)).toBeCloseTo(0.5 / 28, 10);
    expect(periodElapsed(utc(2027, 1, 1), 40)).toBe(0);
    expect(periodElapsed(utc(2027, 1, 1), 0)).toBe(1);
  });
});
