// How long a model spent generating: the request's total time less the wait for the first streamed chunk.
// Without that chunk (a request that was not streamed) or with too short a run there is no honest figure.
export const MIN_GEN_MS = 200;
export const genMs = (latencyMs: number | null, ttftMs: number | null): number | null => {
  if (latencyMs === null || ttftMs === null) return null;
  const ms = latencyMs - ttftMs;
  return ms >= MIN_GEN_MS ? ms : null;
};
// Output tokens per second of generation.
export const tokPerS = (outTokens: number, ms: number): number => (outTokens * 1000) / ms;
