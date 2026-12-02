import { poolGrossRoom, poolPressure, poolRoom, poolStatusDict } from "./budget.ts";
import { promptView, rate as rateRequest, SYSTEM } from "./classifier.ts";
import {
  authClient,
  billingBudget,
  billingSubscription,
  limits,
  limitsHeader,
  mistwatchIdentity,
  rateLimitHeaders,
} from "./compat.ts";
import { keyFor } from "./config.ts";
import type { AppError } from "./errors.ts";
import {
  apiErrorBody,
  appError,
  asException,
  errorHeaders,
  errors,
  isAppError,
  proxyErrorBody,
  toAppError,
} from "./errors.ts";
import { flattenJson, flattenSse, wantsFlat } from "./flatten.ts";
import { FELL_BACK } from "./insights.ts";
import type { Reservation } from "./queue.ts";
import { createQueue } from "./queue.ts";
import { createRateLimiter } from "./ratelimit.ts";
import {
  AUTO_MODELS,
  apply,
  cpLen,
  decide,
  decisionHeader,
  fallbacks,
  routeNote,
  sideCall,
  truthy,
  worthAsking,
} from "./router.ts";
import {
  bodyWithinLimit,
  filterRequestHeaders,
  filterResponseHeaders,
  localRequestAllowed,
  readLimitedBody,
  redactSecrets,
} from "./security.ts";
import type { State } from "./state.ts";
import { blockKey, candidates, classify, exhaustedInfo, isVibe } from "./state.ts";
import type { Account, ChatBody, Decision, PoolStatus } from "./types.ts";

// The proxy buffers a whole body to read model and stream, so the cap is also a memory bound.
const BODY_HINT = "Raise max_body_mb under [server] in config.toml, or send less context.";
// A stream may run this long in all; it is cut earlier only after total_timeout_s without any data.
export const STREAM_MAX_S = 3600;
export const BLOCK_S = 600;
export const BLOCK_429_S = 30;
// The free GLM Flash is tried first for auto; a failure parks it for this long.
export const FREE_FLASH = "zai-glm-5-3-flash-vibe-free";
export const PAID_FLASH = "zai-glm-5-3-flash";
export const FREE_COOLDOWN_S = 600;
// Answers that another account may not give; anything else is about the model or the request.
const ACCOUNT_ERRORS: ReadonlySet<number> = new Set([401, 402, 403, 429]);
// auto stops switching models after this many attempts that never started answering.
const MAX_AUTO_TIMEOUTS = 2;
// Read-only paths Vibe asks with a plain HTTP library or the Mistral SDK, under their User-Agents, not Vibe's.
// Any client with a valid key may read them: none of them spends a budget.
const OPEN_READS = [
  /^\/v1\/models(\/|$)/,
  /^\/v1\/model-catalog$/,
  /^\/v1\/billing\/(budget|subscription)$/,
  /^\/v1\/users\/me$/,
  /^\/v1\/connectors\/bootstrap$/,
  /^\/v1\/connectors\/[^/]+\/auth_url$/,
];
export const ACCOUNTED = [
  "/v1/chat/completions",
  "/v1/fim/completions",
  "/v1/agents/completions",
  "/v1/embeddings",
  "/v1/ocr",
  "/v1/conversations",
  "/v1/moderations",
];
// Mistral bills the classifier to the API budget whichever key it carries: the request is Mistwatch's own, not
// Vibe's. The account the request is going to pays if it has room there, else another one.
const routerPayer = (st: State, first: Account, now: number): { account: Account; status: PoolStatus } | null => {
  for (const account of [first, ...st.cfg.accounts.filter((a) => a.enabled && a !== first)]) {
    if ((st.blockedUntil.get(blockKey(account.name, "api")) ?? 0) > now) continue;
    const status = st.engine.status(account.name, "api", now);
    if (status && poolRoom(status) > 0) return { account, status };
  }
  return null;
};
const CONNECT_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
]);
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const asInt = (v: unknown): number => {
  if (v === undefined || v === null) return 0;
  if (typeof v === "number") return Math.trunc(v);
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && /^[+-]?\d+$/.test(v.trim())) return Number.parseInt(v.trim(), 10);
  throw new TypeError("int() failed");
};
const estimateTokens = (chars: number): number => Math.max(Math.floor(chars / 4), 1);
const pickTruthy = (xs: unknown[]): unknown => {
  for (const x of xs) if (truthy(x)) return x;
  return 0;
};
const extractUsage = (obj: Record<string, unknown>): [number, number, number] | null => {
  const u = obj.usage;
  if (!isRec(u) || (!("prompt_tokens" in u) && !("completion_tokens" in u))) return null;
  const det = isRec(u.prompt_tokens_details) ? u.prompt_tokens_details : {};
  const cached = asInt(pickTruthy([u.num_cached_tokens, det.cached_tokens]));
  return [asInt(pickTruthy([u.prompt_tokens])), asInt(pickTruthy([u.completion_tokens])), cached];
};
const retryable = (e: unknown): boolean =>
  e instanceof TypeError && isRec(e.cause) && typeof e.cause.code === "string" && CONNECT_CODES.has(e.cause.code);
const respond = (body: ConstructorParameters<typeof Response>[0], status: number, headers: Headers): Response =>
  status === 204 || status === 304 ? new Response(null, { status, headers }) : new Response(body, { status, headers });
const deferred = <T>(): { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void } => {
  let resolve: (v: T) => void = () => undefined;
  let reject: (e: unknown) => void = () => undefined;
  const promise = new Promise<T>((ok, err) => {
    resolve = ok;
    reject = err;
  });
  return { promise, resolve, reject };
};
const errorType = (text: string): unknown => {
  try {
    const j: unknown = JSON.parse(text);
    return isRec(j) ? j.type : undefined;
  } catch {
    return undefined;
  }
};
const reasonText = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e));
const pipe = (
  resp: Response,
  feed: ((c: Uint8Array) => void) | null,
  finish: () => void,
  signal: AbortSignal,
): ReadableStream<Uint8Array> => {
  const reader = resp.body?.getReader();
  let done = false;
  const fin = (): void => {
    if (done) return;
    done = true;
    void reader?.cancel().catch(() => undefined);
    finish();
  };
  return new ReadableStream<Uint8Array>({
    start(c) {
      if (signal.aborted) {
        c.error(signal.reason);
        fin();
        return;
      }
      signal.addEventListener(
        "abort",
        () => {
          if (done) return;
          console.warn("response stream cut:", reasonText(signal.reason));
          c.error(signal.reason);
          fin();
        },
        { once: true },
      );
    },
    async pull(c) {
      if (reader === undefined) {
        c.close();
        fin();
        return;
      }
      try {
        const r = await reader.read();
        if (r.done) {
          c.close();
          fin();
          return;
        }
        c.enqueue(r.value);
        try {
          feed?.(r.value);
        } catch {
          // a parser bug must not break the client's stream
        }
      } catch (e) {
        console.warn("upstream stream broke:", reasonText(e));
        c.error(e);
        fin();
      }
    },
    cancel() {
      fin();
    },
  });
};
const makeSseParser = (): {
  feed: (c: Uint8Array) => void;
  flush: () => void;
  usage: () => [number, number, number] | null;
  model: () => string | null;
  outChars: () => number;
} => {
  const dec = new TextDecoder();
  let tail = "";
  let usage: [number, number, number] | null = null;
  let model: string | null = null;
  let outChars = 0;
  const feed = (chunk: Uint8Array): void => {
    tail += dec.decode(chunk, { stream: true });
    const cut = tail.lastIndexOf("\n");
    if (cut < 0) return;
    const part = tail.slice(0, cut);
    tail = tail.slice(cut + 1);
    for (const raw of part.split("\n")) {
      const line = raw.trim();
      if (!line.startsWith("data:") || line.endsWith("[DONE]")) continue;
      let obj: unknown;
      try {
        obj = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      if (!isRec(obj)) continue;
      const m = obj.model;
      if (typeof m === "string" && m !== "") model = m;
      const u = extractUsage(obj);
      if (u !== null) usage = u;
      const choices = obj.choices;
      if (!Array.isArray(choices)) continue;
      for (const ch of choices) {
        const d = isRec(ch) && isRec(ch.delta) ? ch.delta.content : undefined;
        if (typeof d === "string") outChars += cpLen(d);
        else if (Array.isArray(d))
          for (const x of d) if (isRec(x) && typeof x.text === "string") outChars += cpLen(x.text);
        const tcs = isRec(ch) && isRec(ch.delta) ? ch.delta.tool_calls : undefined;
        if (Array.isArray(tcs))
          for (const tc of tcs) {
            const fn = isRec(tc) && isRec(tc.function) ? tc.function : null;
            if (fn === null) continue;
            if (typeof fn.name === "string") outChars += cpLen(fn.name);
            if (typeof fn.arguments === "string") outChars += cpLen(fn.arguments);
          }
      }
    }
  };
  const flush = (): void => feed(new Uint8Array([10]));
  return { feed, flush, usage: () => usage, model: () => model, outChars: () => outChars };
};
export type ProxyOpts = {
  bodyLimit?: number | undefined;
  firstByteTimeoutS?: number | undefined;
  totalTimeoutS?: number | undefined;
  globalRate?: [number, number] | undefined;
  keyRate?: [number, number] | undefined;
  concurrency?: number | undefined;
  maxPending?: number | undefined;
};
export type Proxy = { handle(req: Request, ip?: string): Promise<Response>; drain(graceMs?: number): Promise<void> };
type Cand = { account: Account; pool: string; status: PoolStatus | null };
// One model the request may be sent as. Only `auto` has more than one.
type Option = { decision: Decision | null; model: string | null; body: Uint8Array };
type Failure = { retryable: boolean } & (
  | { error: unknown }
  | { status: number; body: Uint8Array; ct: string; retryAfter: string | null }
);
type Ctx = {
  res: Reservation;
  acct: string;
  pool: string;
  client: string | null;
  model: string | null;
  endpoint: string;
  route: string | null;
  // ms from the request to the first streamed chunk, set while the stream is read
  ttft: number | null;
  estIn: number;
  t0: number;
};
export const createProxy = (st: State, opts: ProxyOpts = {}): Proxy => {
  const cfg = st.cfg;
  const bodyLimit = opts.bodyLimit ?? cfg.max_body_mb * 1024 * 1024;
  const firstByteMs = (opts.firstByteTimeoutS ?? cfg.first_byte_timeout_s) * 1000;
  const totalMs = (opts.totalTimeoutS ?? cfg.total_timeout_s) * 1000;
  const [gLim, gWin] = opts.globalRate ?? [600, 60];
  const [kLim, kWin] = opts.keyRate ?? [300, 60];
  const globalRl = createRateLimiter({ limit: gLim, windowS: gWin });
  const keyRl = createRateLimiter({ limit: kLim, windowS: kWin });
  const queue = createQueue({ concurrency: opts.concurrency ?? 8, maxPending: opts.maxPending ?? 64 });
  const drainCtrl = new AbortController();
  let freeUntil = 0;
  const errResp = (e: AppError): Response =>
    Response.json(proxyErrorBody(e), { status: e.status, headers: errorHeaders(e) });
  const forward = async (req: Request, ip: string): Promise<Response> => {
    if (
      !localRequestAllowed(
        { host: req.headers.get("host"), origin: req.headers.get("origin") },
        { port: cfg.port, extraHosts: cfg.allowed_hosts },
      )
    )
      throw asException(errors.forbiddenHost(cfg.port));
    const url = new URL(req.url);
    const urlPath = url.pathname;
    if (urlPath === "/api" || urlPath.startsWith("/api/"))
      return Response.json(apiErrorBody(appError("mistwatch_not_found", 404, "Not Found")), { status: 404 });
    // per-IP budget and the lock after wrong keys come first, then the key lookup, then the shared limits
    const client = authClient(st, req.headers.get("authorization"), req.headers.get("x-api-key"), ip);
    if (!bodyWithinLimit(req.headers.get("content-length"), bodyLimit))
      throw asException(errors.tooLarge(bodyLimit, BODY_HINT));
    const g = globalRl.check("");
    if (!g.allowed) throw asException(errors.rateLimited(g.retryAfter));
    const kr = keyRl.check(client === null ? "open" : String(client.id));
    if (!kr.allowed) throw asException(errors.rateLimited(kr.retryAfter));
    const openRead = req.method === "GET" && OPEN_READS.some((p) => p.test(urlPath));
    if (cfg.limits.vibe_only && !openRead) {
      const ua = req.headers.get("user-agent") ?? "";
      if (!isVibe(st, ua)) throw asException(errors.notVibe(ua));
    }
    if (req.method === "GET" && urlPath === "/v1/billing/budget")
      return Response.json(billingBudget(st, Date.now() / 1000));
    if (req.method === "GET" && urlPath === "/v1/billing/subscription") return billingSubscription(st);
    // the Vibe CLI greets by this name: the Mistwatch user, not the Mistral account
    if (req.method === "GET" && urlPath === "/v1/users/me") return Response.json(mistwatchIdentity(st, client));
    if (req.method === "GET" && urlPath === "/v1/mistwatch/limits") return Response.json(limits(st, Date.now() / 1000));
    const body = await readLimitedBody(req.body, bodyLimit, BODY_HINT);
    const cls = classify(st, req.headers.get("user-agent") ?? "");
    const accounted = req.method === "POST" && ACCOUNTED.some((p) => urlPath === p || urlPath.startsWith(`${p}/`));
    let parsed: ChatBody = {};
    if (body.length > 0 && (req.headers.get("content-type") ?? "").includes("json")) {
      try {
        const j: unknown = JSON.parse(new TextDecoder().decode(body));
        if (isRec(j)) parsed = j;
      } catch {
        // a non-JSON body is tolerated here and forwards it unchanged
      }
    }
    let model = typeof parsed.model === "string" ? parsed.model : null;
    const wantStream = truthy(parsed.stream);
    const flat = wantsFlat(req.headers);
    const now = Date.now() / 1000;
    const cands: Cand[] = accounted
      ? candidates(st, cls, now)
      : ((): Cand[] => {
          const a = cfg.accounts.find((x) => x.enabled && Object.keys(x.keys).length > 0);
          if (a === undefined) return [];
          // connectors are listed and called with one key, whichever User-Agent asks
          const vibeKey = (cls === "vibe" || urlPath.startsWith("/v1/connectors")) && "vibe" in a.keys;
          return [{ account: a, pool: vibeKey ? "vibe" : (Object.keys(a.keys)[0] ?? cls), status: null }];
        })();
    // what did not complete is kept for the insights page; a failed write must never fail the request
    const noteFailure = (kind: string, status: number | null, model: string | null, cand?: Cand): void => {
      try {
        st.db.addFailure({
          ts: Date.now() / 1000,
          kind,
          status,
          model,
          account: cand?.account.name ?? null,
          pool: cand?.pool ?? null,
          client: client?.name ?? null,
          endpoint: urlPath,
        });
      } catch (e) {
        console.error("cannot record a failure:", e);
      }
    };
    if (cands.length === 0) {
      noteFailure("budget", 429, model);
      const info = exhaustedInfo(st, now, cls);
      throw asException(errors.budget(info.retry_after, info.pools));
    }
    let routed: Decision | null = null;
    let sendBody = body;
    if (
      model !== null &&
      AUTO_MODELS.has(model) &&
      urlPath === "/v1/chat/completions" &&
      Object.keys(parsed).length > 0
    ) {
      const c0 = cands[0];
      if (c0 === undefined) throw asException(errors.internal());
      let llm: number | null = null;
      const side = sideCall(parsed);
      if (side === null && cfg.router.llm_classifier) {
        const payer = worthAsking(parsed) ? routerPayer(st, c0.account, Date.now() / 1000) : null;
        let key0: string | null = null;
        if (payer !== null) {
          try {
            key0 = keyFor(payer.account, "api") ?? keyFor(payer.account, Object.keys(payer.account.keys)[0] ?? "");
          } catch (e) {
            console.error(`cannot resolve classifier key for ${payer.account.name}:`, e);
          }
        }
        if (payer !== null && key0) {
          const [cp] = st.prices.lookup(cfg.router.classifier_model);
          const cEst =
            (((estimateTokens(cpLen(promptView(parsed)) + cpLen(SYSTEM)) + 1) * cp.input + 24 * cp.output) / 1e6) *
            cfg.usd_to_eur;
          const cres = st.engine.tryReserve(payer.account.name, "api", cEst, poolGrossRoom(payer.status));
          if (cres !== null) {
            let started = false;
            // the task owns the reservation once it runs: usage is booked and the hold settled only when it ends
            const task = async (sig: AbortSignal): Promise<number | null> => {
              started = true;
              try {
                const res = await rateRequest(
                  st.fetch,
                  cfg.upstream,
                  key0,
                  parsed,
                  cfg.router.classifier_model,
                  cfg.router.classifier_timeout_s,
                  sig,
                );
                if (res === null) return null;
                const [s, pt, ct] = res;
                if (pt || ct) {
                  const [c] = st.prices.costEur(cfg.router.classifier_model, pt, ct);
                  st.db.addLedger({
                    ts: Date.now() / 1000,
                    account: payer.account.name,
                    pool: "api",
                    client: "(router)",
                    model: cfg.router.classifier_model,
                    endpoint: "router",
                    route: "rating the prompt",
                    prompt_tokens: pt,
                    completion_tokens: ct,
                    cost_eur: c,
                    source: "proxy",
                    status: 200,
                  });
                }
                return s;
              } finally {
                cres.settle();
              }
            };
            try {
              llm = await queue.run(task, {
                signal: AbortSignal.any([req.signal, drainCtrl.signal]),
                timeoutMs: cfg.router.classifier_timeout_s * 1000,
              });
            } catch (e) {
              if (!started) cres.release();
              if (req.signal.aborted) throw e;
            }
          }
        }
      }
      routed =
        side ?? decide(parsed, c0.status === null ? 1.0 : poolPressure(c0.status), llm, (m) => st.prices.lookup(m)[0]);
      parsed = apply(parsed, routed);
      sendBody = new TextEncoder().encode(JSON.stringify(parsed));
      model = routed.model;
      console.info(`auto -> ${decisionHeader(routed)} | ${routed.reason}`);
    }
    const encode = (b: ChatBody): Uint8Array => new TextEncoder().encode(JSON.stringify(b));
    const first: Option = { decision: routed, model, body: sendBody };
    const auto = routed !== null;
    const options: Option[] = [first];
    if (routed !== null)
      for (const d of fallbacks(parsed, routed))
        options.push({ decision: d, model: d.model, body: encode(apply(parsed, d)) });
    const wantedOut = asInt(pickTruthy([parsed.max_tokens, 1024]));
    const estOut = Number.isFinite(wantedOut) && wantedOut > 0 ? wantedOut : 1024;
    const fwdPairs = filterRequestHeaders(req.headers);
    const t0 = Date.now() / 1000;
    const drainSig = AbortSignal.any([req.signal, drainCtrl.signal]);
    const failures: Failure[] = [];
    let attempts = 0;
    let skipped = 0;
    let timeouts = 0;
    const book = (
      ctx: Ctx,
      usage: [number, number, number] | null,
      status: number,
      estFlag: boolean,
      o: { pages?: number | null; model?: string | null } = {},
    ): void => {
      try {
        const modelName = o.model || ctx.model;
        let cost: number;
        let exact: boolean;
        let p: number;
        let c: number;
        let cached: number;
        if (o.pages !== null && o.pages !== undefined) {
          cost = st.prices.pagesCostEur(o.pages);
          exact = true;
          p = o.pages;
          c = 0;
          cached = 0;
        } else if (usage !== null) {
          [p, c, cached] = usage;
          [cost, exact] = st.prices.costEur(modelName, p, c, cached);
        } else {
          return;
        }
        st.db.addLedger({
          ts: Date.now() / 1000,
          account: ctx.acct,
          pool: ctx.pool,
          client: ctx.client,
          model: modelName,
          endpoint: ctx.endpoint,
          prompt_tokens: p,
          completion_tokens: c,
          cached_tokens: cached,
          cost_eur: cost,
          source: "proxy",
          estimated: estFlag || !exact ? 1 : 0,
          status,
          latency_ms: Math.trunc((Date.now() / 1000 - ctx.t0) * 1000),
          route: ctx.route,
          ttft_ms: ctx.ttft,
        });
      } finally {
        ctx.res.settle();
      }
    };
    const bookJson = (ctx: Ctx, status: number, content: Uint8Array): void => {
      if (status >= 400) {
        ctx.res.release();
        return;
      }
      let obj: unknown = null;
      try {
        obj = JSON.parse(new TextDecoder().decode(content));
      } catch {
        // body was not json: nothing to book
      }
      const rec = isRec(obj) ? obj : null;
      const ui = rec !== null && isRec(rec.usage_info) ? rec.usage_info : null;
      const pages = ui !== null && typeof ui.pages_processed === "number" ? ui.pages_processed : null;
      book(ctx, rec === null ? null : extractUsage(rec), status, false, {
        pages,
        model: rec !== null && typeof rec.model === "string" ? rec.model : null,
      });
    };
    // The client's own pool is tried with every model before the other pool is touched.
    const own = cands.filter((c) => c.pool === cls);
    const groups = own.length > 0 ? [own, cands.filter((c) => c.pool !== cls)] : [cands];
    const plan = groups.flatMap((g) => options.flatMap((option) => g.map((cand) => ({ option, cand }))));
    const failedOptions = new Set<Option>();
    // Models refused as billed to the other budget. That can be about this request (a side call such as a title)
    // and not the model, so they are blocked only once another model answers the same request on that pool.
    const doubted: { cand: Cand; model: string }[] = [];
    let freeOk = auto && Date.now() / 1000 >= freeUntil;
    const parkFree = (why: string): void => {
      console.warn(`free ${FREE_FLASH} ${why}; using ${PAID_FLASH} for ${FREE_COOLDOWN_S}s`);
      freeUntil = Date.now() / 1000 + FREE_COOLDOWN_S;
      freeOk = false;
    };
    for (let i = 0; i < plan.length; i++) {
      const next = plan[i];
      if (next === undefined || failedOptions.has(next.option)) continue;
      const { option, cand } = next;
      const isBlocked = (m?: string): boolean =>
        (st.blockedUntil.get(blockKey(cand.account.name, cand.pool, m)) ?? 0) > Date.now() / 1000;
      // The free variant belongs to Vibe Code, so it is only tried on the Vibe pool.
      const free = freeOk && option.model === PAID_FLASH && cand.pool === "vibe" && !isBlocked(FREE_FLASH);
      model = free ? FREE_FLASH : option.model;
      if (cand.status !== null && (isBlocked() || isBlocked(model ?? ""))) {
        skipped += 1;
        continue;
      }
      sendBody = free
        ? encode({ ...parsed, model: FREE_FLASH, reasoning_effort: option.decision?.effort })
        : option.body;
      const [price] = st.prices.lookup(option.model);
      const estIn = estimateTokens(sendBody.length);
      const est = ((estIn * price.input + estOut * price.output) / 1e6) * cfg.usd_to_eur;
      let key: string | null;
      try {
        key = keyFor(cand.account, cand.pool);
      } catch (e) {
        console.error(`cannot resolve key for ${cand.account.name}:`, e);
        continue;
      }
      if (!key) continue;
      const fresh = cand.status === null ? null : st.engine.status(cand.account.name, cand.pool, Date.now() / 1000);
      const h = new Headers();
      try {
        for (const [k, v] of fwdPairs) h.set(k, v);
        h.set("authorization", `Bearer ${key}`);
      } catch {
        console.error(`invalid key for ${cand.account.name}/${cand.pool}`);
        continue;
      }
      const res = fresh === null ? null : st.engine.tryReserve(cand.account.name, cand.pool, est, poolGrossRoom(fresh));
      if (cand.status !== null && res === null) {
        skipped += 1;
        continue;
      }
      const ac = new AbortController();
      const onAbort = (s: AbortSignal): void => {
        if (s.aborted) ac.abort(s.reason);
        else s.addEventListener("abort", () => ac.abort(s.reason), { once: true });
      };
      onAbort(req.signal);
      const upstreamErr = (e: unknown): unknown => {
        if (isAppError(e)) return e;
        if (ac.signal.aborted && isAppError(ac.signal.reason)) return ac.signal.reason;
        return asException(errors.upstream());
      };
      const held = deferred<void>();
      const early = deferred<Response>();
      let firstByteTimer: ReturnType<typeof setTimeout> | undefined;
      const totalTimer = setTimeout(
        () => ac.abort(asException(errors.upstreamTimeout(totalMs / 1000, "total"))),
        totalMs,
      );
      totalTimer.unref();
      const heldResolve = (): void => held.resolve();
      attempts += 1;
      const job = queue.run(
        async (sig) => {
          onAbort(sig);
          firstByteTimer = setTimeout(
            () => ac.abort(asException(errors.upstreamTimeout(firstByteMs / 1000, "first_byte"))),
            wantStream ? firstByteMs : totalMs,
          );
          firstByteTimer.unref();
          try {
            const resp = await st.fetch(`${cfg.upstream}${urlPath}${url.search}`, {
              method: req.method,
              headers: h,
              body: sendBody.length === 0 || req.method === "GET" || req.method === "HEAD" ? null : sendBody,
              signal: ac.signal,
              redirect: "manual",
            });
            early.resolve(resp);
            await held.promise;
          } catch (e) {
            early.reject(e);
            throw e;
          } finally {
            clearTimeout(firstByteTimer);
            clearTimeout(totalTimer);
          }
        },
        { signal: drainSig, timeoutMs: wantStream ? Math.max(totalMs, STREAM_MAX_S * 1000) : totalMs },
      );
      void job.then(undefined, (e: unknown) => early.reject(e));
      let resp: Response;
      try {
        resp = await early.promise;
      } catch (e) {
        res?.release();
        clearTimeout(totalTimer);
        if (req.signal.aborted) throw upstreamErr(e);
        const connect = retryable(e);
        const err = upstreamErr(e);
        const code = isAppError(err) ? err.code : null;
        noteFailure(code === "mistwatch_upstream_timeout" ? "timeout" : "network", null, model, cand);
        // Only a stream's first-byte limit is short enough to be worth another try.
        const timedOut = code === "mistwatch_upstream_timeout" && wantStream;
        const switchable = auto && !drainCtrl.signal.aborted && (timedOut || code === "mistwatch_upstream");
        if (!connect && !switchable) throw err;
        console.warn(`upstream ${model} via ${cand.account.name}/${cand.pool} failed:`, reasonText(e));
        if (!connect) failures.push({ retryable: true, error: err });
        if (timedOut) timeouts += 1;
        if (timeouts >= MAX_AUTO_TIMEOUTS) break;
        if (free) {
          parkFree("did not answer");
          i--;
        } else if (!connect) failedOptions.add(option);
        continue;
      }
      clearTimeout(firstByteTimer);
      if (resp.status >= 400) noteFailure(free ? "free-refused" : "http", resp.status, model, cand);
      if (free && resp.status >= 400) {
        // The free variant refused (quota, not offered on this key, ...): use the paid model for a while.
        await resp.arrayBuffer().catch(() => null);
        parkFree(`answered ${resp.status}`);
        res?.release();
        heldResolve();
        i--;
        continue;
      }
      try {
        if (cand.status !== null && resp.status >= 400 && (auto || ACCOUNT_ERRORS.has(resp.status))) {
          const raw = new Uint8Array(await resp.arrayBuffer());
          const text = new TextDecoder().decode(raw);
          console.warn(
            `upstream ${resp.status} for ${model} via ${cand.account.name}/${cand.pool}:`,
            redactSecrets(text.slice(0, 300), [key]),
          );
          if (ACCOUNT_ERRORS.has(resp.status)) {
            // A bad key or this pool's spent budget takes the pool out; anything else may be about this model only.
            const type = resp.status === 402 ? errorType(text) : null;
            const wholePool = resp.status === 401 || type === `billing_${cand.pool}_budget_exhausted`;
            const otherBudget = !wholePool && /^billing_(vibe|api)_budget_exhausted$/.test(String(type));
            if (otherBudget) doubted.push({ cand, model: model ?? "" });
            else
              st.blockedUntil.set(
                blockKey(cand.account.name, cand.pool, wholePool ? undefined : (model ?? "")),
                Date.now() / 1000 + (resp.status === 429 ? BLOCK_429_S : BLOCK_S),
              );
          } else failedOptions.add(option);
          failures.push({
            retryable: resp.status === 429 || resp.status >= 500,
            status: resp.status,
            body: raw,
            ct: resp.headers.get("content-type") ?? "application/json",
            retryAfter: resp.headers.get("retry-after"),
          });
          res?.release();
          heldResolve();
          continue;
        }
        if (resp.status < 400)
          for (const d of doubted)
            if (d.cand.account.name === cand.account.name && d.cand.pool === cand.pool && d.model !== model)
              st.blockedUntil.set(blockKey(d.cand.account.name, d.cand.pool, d.model), Date.now() / 1000 + BLOCK_S);
        if (option !== first) console.info(`auto fallback -> ${model} via ${cand.account.name}/${cand.pool}`);
        const hdrs = new Headers();
        for (const [k, v] of filterResponseHeaders(resp.headers)) hdrs.set(k, v);
        hdrs.set("x-mw-account", cand.account.name);
        hdrs.set("x-mw-pool", cand.pool);
        if (option.decision !== null) hdrs.set("x-mw-routed", decisionHeader(option.decision));
        if (cand.status !== null) {
          hdrs.set("x-mw-room-eur", poolRoom(cand.status).toFixed(4));
          const dict = poolStatusDict(cand.status);
          hdrs.set("x-mw-limits", limitsHeader(dict));
          for (const [k, v] of Object.entries(rateLimitHeaders(dict, Date.now() / 1000))) hdrs.set(k, v);
        }
        if (cand.status === null) {
          if (resp.body === null || resp.status === 204 || resp.status === 304) {
            heldResolve();
            return new Response(null, { status: resp.status, headers: hdrs });
          }
          return respond(pipe(resp, null, heldResolve, ac.signal), resp.status, hdrs);
        }
        if (res === null) throw asException(errors.internal());
        const ctx: Ctx = {
          res,
          acct: cand.account.name,
          pool: cand.pool,
          client: client?.name ?? null,
          model,
          endpoint: urlPath,
          route:
            option.decision === null
              ? null
              : routeNote(option.decision) + (option !== first && first.model ? `${FELL_BACK}${first.model}` : ""),
          ttft: null,
          estIn,
          t0,
        };
        if (wantStream && resp.status === 200) {
          const sse = makeSseParser();
          // a stream that keeps sending data may outlive total_timeout_s; only silence for that long cuts it
          let idle: ReturnType<typeof setTimeout> | undefined;
          const touch = (): void => {
            clearTimeout(idle);
            idle = setTimeout(() => ac.abort(asException(errors.upstreamTimeout(totalMs / 1000, "idle"))), totalMs);
            idle.unref();
          };
          clearTimeout(totalTimer);
          touch();
          const piped = pipe(
            resp,
            (c) => {
              touch();
              if (ctx.ttft === null) ctx.ttft = Math.trunc((Date.now() / 1000 - t0) * 1000);
              sse.feed(c);
            },
            () => {
              clearTimeout(idle);
              try {
                sse.flush();
              } catch {
                // keep what was parsed so far
              }
              try {
                book(ctx, sse.usage() ?? [estIn, estimateTokens(sse.outChars()), 0], 200, sse.usage() === null, {
                  model: sse.model(),
                });
              } finally {
                heldResolve();
              }
            },
            ac.signal,
          );
          return respond(flat ? piped.pipeThrough(flattenSse()) : piped, resp.status, hdrs);
        }
        let content: Uint8Array;
        try {
          content = new Uint8Array(await resp.arrayBuffer());
        } catch (e) {
          if (resp.status >= 200 && resp.status < 300) book(ctx, [estIn, estOut, 0], resp.status, true);
          throw e;
        }
        bookJson(ctx, resp.status, content);
        heldResolve();
        return respond(flat ? flattenJson(content) : content, resp.status, hdrs);
      } catch (e) {
        res?.release();
        heldResolve();
        throw upstreamErr(e);
      }
    }
    // The client hears about a failure that a retry can fix, if there was one, else about the first.
    const failure = failures.find((f) => f.retryable) ?? failures[0];
    if (failure !== undefined) {
      if ("error" in failure) throw failure.error;
      const h = new Headers({ "content-type": failure.ct });
      if (failure.status === 429) h.set("retry-after", failure.retryAfter ?? String(BLOCK_429_S));
      return respond(failure.body, failure.status, h);
    }
    if (attempts === 0 && skipped > 0) {
      noteFailure("budget", 429, model);
      const models = options.flatMap((o) => (o.model === null ? [""] : [o.model]));
      const info = exhaustedInfo(st, Date.now() / 1000, cls, models);
      throw asException(errors.budget(info.retry_after, info.pools));
    }
    throw asException(errors.upstream());
  };
  const handle = async (req: Request, ip = "?"): Promise<Response> => {
    try {
      return await forward(req, ip);
    } catch (e) {
      return errResp(toAppError(e));
    }
  };
  const drain = async (graceMs = 5000): Promise<void> => {
    const until = Date.now() + graceMs;
    while ((queue.active > 0 || queue.pending > 0) && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    drainCtrl.abort(asException(errors.shuttingDown()));
    const end = Date.now() + 1000;
    while (queue.active > 0 && Date.now() < end) await new Promise((r) => setTimeout(r, 25));
  };
  return { handle, drain };
};
