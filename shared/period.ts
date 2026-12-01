// One calendar month before a reset: when the period that ends there began.
export const periodStart = (resetAt: number): number => {
  const d = new Date(resetAt * 1000);
  const day = d.getUTCDate();
  d.setUTCMonth(d.getUTCMonth() - 1, 1);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime() / 1000;
};
// How much of the period has passed, 0 to 1. Months differ in length, so it is measured against this one.
export const periodElapsed = (resetAt: number, daysLeft: number): number =>
  Math.min(1, Math.max(0, 1 - (daysLeft * 86400) / (resetAt - periodStart(resetAt))));
