import type {
  InsightExpensive,
  InsightExternal,
  InsightFailure,
  InsightModelRow,
  InsightRoute,
  InsightsResponse,
  UsageRange,
} from "../../../shared/api.ts";
import { api } from "../api.ts";
import { h, keysOf } from "../dom.ts";
import { latest, stepTab } from "../flow.ts";
import { cachePct, errMsg, eur, eur4, exact, when } from "../format.ts";
import { asRange, RANGES } from "../labels.ts";
import { pref } from "../state.ts";
import { emptyState, errState, pageHead, skel, td } from "../ui.ts";

const ms = (v: number | null): string =>
  v === null ? "—" : v < 1000 ? `${Math.round(v)} ms` : `${(v / 1000).toFixed(1)} s`;
const rate = (v: number | null): string => (v === null ? "—" : `${v.toFixed(v < 10 ? 1 : 0)} tok/s`);
const pct = (v: number | null): string => (v === null ? "—" : `${v < 10 ? v.toFixed(1) : Math.round(v)} %`);
const KIND: Record<string, string> = {
  budget: "Refused: no budget room",
  http: "Mistral error",
  timeout: "Timed out",
  network: "Connection failed",
  "free-refused": "Free variant refused",
};
const table = (head: [string, boolean][], rows: HTMLElement[]): HTMLElement =>
  h(
    "div",
    { class: "tw" },
    h(
      "table",
      { class: "tbl stack" },
      h(
        "thead",
        {},
        h(
          "tr",
          {},
          head.map(([t, n]) => h("th", { class: n ? "n" : "" }, t)),
        ),
      ),
      h("tbody", {}, rows),
    ),
  );
const card = (title: string, note: string | null, ...body: (HTMLElement | null)[]): HTMLElement =>
  h(
    "section",
    { class: "card", "aria-label": title },
    h("div", { class: "card-h" }, h("h2", {}, title)),
    note ? h("p", { class: "mut sm", style: "margin:0 0 .75rem" }, note) : null,
    body,
  );

const routing = (d: InsightsResponse): HTMLElement => {
  const r = d.routing;
  const saved = r.reference_cost_eur - r.auto_cost_eur;
  const note =
    r.auto_requests === 0
      ? "No request went through auto in this period."
      : `auto handled ${exact(r.auto_requests)} requests for ${eur4(r.auto_cost_eur)}. The same requests on ${r.reference_name} would have cost about ${eur4(r.reference_cost_eur)}${r.reference_cost_eur > 0 ? `, so routing ${saved >= 0 ? "saved" : "cost"} about ${eur4(Math.abs(saved))} (${Math.round((Math.abs(saved) / r.reference_cost_eur) * 100)} %)` : ""}. An estimate: it prices the same tokens on one fixed model.`;
  const row = (g: InsightRoute): HTMLElement =>
    h(
      "tr",
      {},
      td("Group", "", g.label),
      td("Requests", "n", exact(g.requests)),
      td("Cost", "n", eur4(g.cost_eur)),
      td("Models", "", g.models.map((m) => `${m.name} ×${exact(m.requests)}`).join(", ")),
    );
  return card(
    "How auto routed",
    note,
    d.routing.groups.length
      ? table(
          [
            ["Group", false],
            ["Requests", true],
            ["Cost", true],
            ["Models", false],
          ],
          d.routing.groups.map(row),
        )
      : null,
  );
};

const cacheCard = (d: InsightsResponse): HTMLElement => {
  const c = d.cache;
  return card(
    "Cache",
    c.prompt_tokens === 0
      ? "No prompts in this period."
      : `${pct(c.hit_pct)} of ${exact(c.prompt_tokens)} prompt tokens came from the cache (${exact(c.cached_tokens)}). You paid ${eur4(c.paid_eur)}; without the cache it would have been about ${eur4(c.paid_eur + c.saved_eur)}, so the cache saved about ${eur4(c.saved_eur)}.`,
  );
};

const routerCard = (d: InsightsResponse): HTMLElement => {
  const r = d.router;
  return card(
    "Router overhead",
    r.calls === 0
      ? "The tiny rating model was not called in this period."
      : `${exact(r.calls)} rating calls cost ${eur4(r.cost_eur)}${r.share_pct === null ? "" : `, ${pct(r.share_pct)} of all spending`}. ${exact(r.rated_requests)} requests were rated, so ${(r.calls / Math.max(r.rated_requests, 1)).toFixed(2)} calls per rated request (a prompt in an agent loop is rated about twice, not on every turn).`,
  );
};

const modelsCard = (rows: InsightModelRow[]): HTMLElement | null =>
  rows.length === 0
    ? null
    : card(
        "Models",
        "First token and speed are measured on streamed requests only; speed counts the time after the first chunk.",
        table(
          [
            ["Model", false],
            ["Requests", true],
            ["Cost", true],
            ["Per request", true],
            ["Avg prompt", true],
            ["Cache", true],
            ["First token p50 / p95", true],
            ["Speed p50", true],
            ["Failed", true],
            ["As fallback", true],
          ],
          rows.map((m) =>
            h(
              "tr",
              {},
              h("td", { "data-l": "Model", class: "max trunc", title: m.model }, m.name),
              td("Requests", "n", exact(m.requests)),
              td("Cost", "n", eur4(m.cost_eur)),
              td("Per request", "n", eur4(m.avg_cost_eur)),
              td("Avg prompt", "n", exact(m.avg_prompt_tokens)),
              td("Cache", "n", pct(m.cache_pct)),
              td("First token p50 / p95", "n", `${ms(m.ttft_p50_ms)} / ${ms(m.ttft_p95_ms)}`),
              td("Speed p50", "n", rate(m.tok_s_p50)),
              td("Failed", "n", exact(m.failures)),
              td("As fallback", "n", exact(m.as_fallback)),
            ),
          ),
        ),
      );

const failuresCard = (f: InsightsResponse["failures"]): HTMLElement => {
  const row = (x: InsightFailure): HTMLElement =>
    h(
      "tr",
      {},
      td("Model", "max trunc", x.name ?? "—"),
      td("What", "", KIND[x.kind] ?? x.kind),
      td("Status", "n", x.status === null ? "—" : String(x.status)),
      td("Count", "n", exact(x.count)),
    );
  return card(
    "Failures and fallbacks",
    f.total === 0 && f.fallbacks === 0
      ? "Nothing failed in this period."
      : `${exact(f.upstream)} upstream failures (errors, timeouts, refused free variant), ${exact(f.refused_by_budget)} requests refused because no budget had room, and ${exact(f.fallbacks)} requests answered by a fallback model after the first choice failed.`,
    f.items.length
      ? table(
          [
            ["Model", false],
            ["What", false],
            ["Status", true],
            ["Count", true],
          ],
          f.items.map(row),
        )
      : null,
  );
};

const expensiveCard = (rows: InsightExpensive[]): HTMLElement | null =>
  rows.length === 0
    ? null
    : card(
        "Most expensive requests",
        "Usually a large context: look at the prompt size and how much of it came from the cache.",
        table(
          [
            ["When", false],
            ["Model", false],
            ["Key", false],
            ["Tokens in / out", true],
            ["Cache", true],
            ["Cost", true],
          ],
          rows.map((r) =>
            h(
              "tr",
              {},
              td("When", "", when(r.ts)),
              td("Model", "max trunc", r.name ?? r.model ?? "—"),
              td("Key", "max trunc", r.client ?? "—"),
              td(
                "Tokens in / out",
                "n",
                r.prompt_tokens === null ? "—" : `${exact(r.prompt_tokens)} / ${exact(r.completion_tokens ?? 0)}`,
              ),
              td("Cache", "n", cachePct(r.cached_tokens, r.prompt_tokens)),
              td("Cost", "n", eur4(r.cost_eur)),
            ),
          ),
        ),
      );

const externalCard = (rows: InsightExternal[]): HTMLElement | null =>
  rows.length === 0
    ? null
    : card(
        "Outside Mistwatch",
        "Spending Mistral reports that did not pass through this proxy (another client, Vibe Desktop going direct, voice, plugins).",
        table(
          [
            ["Budget", false],
            ["Seen by Mistwatch", true],
            ["Reported beyond that", true],
            ["Share outside", true],
          ],
          rows.map((e) => {
            const all = e.seen_eur + e.external_eur;
            return h(
              "tr",
              {},
              td("Budget", "", e.pool === "vibe" ? "Vibe Code" : "Studio (API)"),
              td("Seen by Mistwatch", "n", eur(e.seen_eur)),
              td("Reported beyond that", "n", eur(e.external_eur)),
              td("Share outside", "n", all > 0 ? pct((e.external_eur / all) * 100) : "—"),
            );
          }),
        ),
      );

export const viewInsights = async (main: HTMLElement): Promise<void> => {
  let range: UsageRange = asRange(pref.get("range", "7d"));
  const guard = latest();
  const body = h(
    "div",
    { class: "stack" },
    h("div", { class: "card" }, skel("40%", "1.25rem"), h("div", { style: "height:1rem" }), skel("100%", "6rem")),
  );
  const keys = keysOf(RANGES);
  const tabs = keys.map((r) => h("button", { class: "tab", role: "tab", onclick: () => pick(r) }, r));
  const strip = h("div", { class: "tabs", role: "tablist", "aria-label": "Time range" }, tabs);
  strip.addEventListener("keydown", (e) => {
    const to = stepTab(
      tabs.length,
      tabs.findIndex((t) => t === document.activeElement),
      e.key,
    );
    const next = to === null ? undefined : keys[to];
    if (next === undefined) return;
    e.preventDefault();
    tabs[to ?? 0]?.focus();
    pick(next);
  });
  const mark = (): void =>
    tabs.forEach((t, i) => {
      const on = keys[i] === range;
      t.setAttribute("aria-selected", String(on));
      t.tabIndex = on ? 0 : -1;
    });
  const load = async (): Promise<void> => {
    const ticket = guard.next();
    let d: InsightsResponse;
    try {
      d = await api.insights(range);
    } catch (e) {
      if (guard.isCurrent(ticket) && body.isConnected) body.replaceChildren(errState(errMsg(e), () => void load()));
      return;
    }
    if (!guard.isCurrent(ticket) || !body.isConnected) return;
    body.replaceChildren(
      ...(d.requests === 0 && d.router.calls === 0 && d.failures.total === 0
        ? [emptyState("overview", "Nothing to show yet", "No requests went through Mistwatch in this period.")]
        : [
            routing(d),
            cacheCard(d),
            routerCard(d),
            modelsCard(d.models),
            failuresCard(d.failures),
            expensiveCard(d.expensive),
            externalCard(d.external),
          ].flatMap((x) => (x ? [x] : []))),
    );
  };
  const pick = (r: UsageRange): void => {
    range = r;
    pref.set("range", r);
    mark();
    void load();
  };
  main.append(
    pageHead(
      "Insights",
      "How the router decides, what the cache saves and what failed. Figures come from the requests Mistwatch handled; history before this version has no first-token or failure data.",
      strip,
    ),
    body,
  );
  mark();
  await load();
};
