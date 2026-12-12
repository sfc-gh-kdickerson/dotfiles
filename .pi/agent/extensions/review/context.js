import { applyUiTheme, choice, defaultUiTheme, osTheme, preferenceKey, readPreferences, uiThemes, writePreference } from "./appearance.js";
import { createSessionFetch, pollMs as defaultPollMs, requestTimeoutMs } from "./session.js";

const $ = id => document.getElementById(id);
const capability = location.hash.slice(1);
let pacing = { pollMs: defaultPollMs, requestTimeoutMs };
const sessionFetch = createSessionFetch(capability, {
  epoch: document.querySelector("meta[name=pi-session]")?.content,
  timeoutMs: () => pacing.requestTimeoutMs,
});
// Code and Markdown links return to the view the review page last recorded in the query.
{
  const [folder, ...rest] = location.search.slice(1).split("&");
  const pick = keys => rest.filter(part => !keys.some(key => part.startsWith(`${key}=`)));
  const md = rest.find(part => part.startsWith("md="));
  $("code-link").search = `?${[folder, ...pick(["md", "view"]), "view=code"].join("&")}`;
  $("markdown-link").search = `?${[folder, ...pick(["md", "view"]), md ?? "md="].join("&")}`;
  $("visualizations-link").search = location.search;
  $("code-link").hash = $("markdown-link").hash = $("visualizations-link").hash = capability;
}
// The query starts with the launch folder's name; the review page appends its view after `&`.
const dir = decodeURIComponent(location.search.slice(1).split("&")[0]);
if (dir) document.title = `${dir} · ${document.title}`;

const format = new Intl.NumberFormat();
const money = new Intl.NumberFormat(undefined, { style: "currency", currency: "USD", maximumFractionDigits: 6 });
const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const clock = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const dateLabel = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", year: "numeric" });
const tokens = value => (value == null ? "Unknown" : format.format(value));
const dollars = value => (value == null ? "Unknown" : value > 0 && value < 0.000001 ? `<${money.format(0.000001)}` : money.format(value));
const time = value => (value == null ? "Unknown time" : clock.format(value));
const day = value => (value == null ? "Unknown date" : dateLabel.format(value));
const pct = value => `${Math.round(100 * value)}%`;
function duration(ms) {
  if (ms == null) return null;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.floor(ms / 1000),
    minutes = Math.floor(seconds / 60);
  return minutes < 60 ? `${minutes}m ${seconds % 60}s` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}
const measured = ({ value, missing }, render) => (value == null ? "Unknown" : `${missing ? "≥" : ""}${render(value)}`);
const requestMetrics = [
  ["input", "Uncached input"],
  ["read", "Cache read"],
  ["write", "Cache write"],
  ["output", "Output"],
];
const roleColors = {
  system: "system",
  user: "user",
  assistant: "assistant",
  toolResult: "tool",
  bashExecution: "tool",
  compactionSummary: "summary",
  branchSummary: "summary",
};
const roleName = role =>
  ({
    toolResult: "Tool result",
    bashExecution: "Shell output",
    compactionSummary: "Compaction summary",
    branchSummary: "Branch summary",
    custom: "Extension message",
  })[role] ?? role.charAt(0).toUpperCase() + role.slice(1);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const list = entries => {
  const dl = el("dl");
  for (const [label, value] of entries) {
    const term = el("dt");
    term.append(label);
    dl.append(term, el("dd", value));
  }
  return dl;
};
const svg = (tag, attrs = {}) => {
  const node = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
};
function swatch(label, color) {
  const key = el("span", undefined, "context-key");
  const mark = el("span", undefined, "context-swatch");
  mark.dataset.color = color;
  mark.setAttribute("aria-hidden", "true");
  key.append(mark, document.createTextNode(label));
  return key;
}
function stack(segments, scale) {
  if (!(scale > 0) || segments.some(([, value]) => value == null)) return null;
  const bar = svg("svg", { viewBox: "0 0 100 10", preserveAspectRatio: "none", class: "context-stack", "aria-hidden": "true" });
  let offset = 0;
  for (const [color, count] of segments) {
    const width = (100 * count) / scale;
    if (width > 0) bar.append(svg("rect", { x: offset, width, height: 10, "data-color": color }));
    offset += width;
  }
  return bar;
}
const hitRate = request => (request?.prompt > 0 && request.read != null ? pct(request.read / request.prompt) : null);
const costMode = () => $("timeline-unit").value === "cost";
const measure = request =>
  costMode() ? request.cost.total : request.prompt == null || request.output == null ? null : request.prompt + request.output;
function segmentsFor(request) {
  const segments = requestMetrics.map(([key]) => [key, (costMode() ? request.cost : request)[key]]);
  if (!costMode()) return segments;
  const total = request.cost.total;
  const sum = segments.reduce((n, [, v]) => n + v, 0);
  return total != null && (segments.some(([, v]) => v == null) || Math.abs(sum - total) > Math.max(total * 1e-5, 1e-9))
    ? [["billed", total]]
    : segments;
}
const unitValue = value => (costMode() ? dollars(value) : value == null ? "Unknown" : `${tokens(value)} tokens`);
function dated(value) {
  const node = el("time", time(value));
  if (value != null) {
    node.dateTime = new Date(value).toISOString();
    const full = `${day(value)} · ${new Date(value).toLocaleTimeString()}`;
    node.title = full;
    node.addEventListener("pointerenter", () => {
      const age = Date.now() - value;
      node.title = age >= 60_000 ? `${full} · ${duration(age)} ago` : full;
    });
  }
  return node;
}
function sourceText(source, at, acp) {
  if (source === "observed") return `Observed at Pi’s context hook · ${day(at)} ${time(at)}`;
  return acp ? "Raw branch projection · ACP compression not applied" : "Reconstructed branch projection · request-time changes not shown";
}
async function api(path, options = {}) {
  const { grant, body, keepalive } = options;
  const headers = {};
  if (grant) headers["X-Pi-Inspection"] = grant;
  if (body) headers["Content-Type"] = "application/json";
  const response = await sessionFetch(path, { method: body ? "POST" : "GET", headers, body: body && JSON.stringify(body), keepalive });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result?.error ?? "Dashboard request failed."), { status: response.status });
  return result;
}
function connection(live) {
  const state = live ? "Live" : "Offline";
  if ($("connection").textContent === state) return;
  $("signal").dataset.connected = String(live);
  $("connection").textContent = state;
  $("connection").title = live ? "Pi session connected" : "Pi session disconnected";
}
function showError(text) {
  if ($("error").textContent !== text) $("error").textContent = text;
  $("error").hidden = !text;
}
function inspectionState(text = "") {
  $("inspecting").hidden = !grant;
  $("inspect").textContent = grant ? "Stop" : "Inspect content";
  if ($("inspection-status").textContent !== text) $("inspection-status").textContent = text;
  $("inspection-status").hidden = !text;
}
function progress(value, max, label) {
  const bar = el("progress");
  bar.max = Math.max(1, max);
  bar.value = value;
  bar.setAttribute("aria-label", label);
  return bar;
}
function paintCurrent({ workspace, model, occupancy, breakdown, summary, acp, thresholds }) {
  const n = occupancy?.tokens,
    max = occupancy?.window,
    reserve = occupancy?.reserve;
  const metrics = el("div", undefined, "context-occupancy");
  metrics.append(el("strong", occupancy?.percent == null ? "Unknown" : `${occupancy.percent.toFixed(1)}%`, "context-metric"));
  if (n != null && max > 0) metrics.append(el("span", `${tokens(n)} / ${tokens(max)} tokens`, "context-meta"));
  const nodes = [metrics];
  if (max > 0) {
    const meter = el("div", undefined, "context-meter");
    const trigger = reserve == null ? null : Math.max(0, max - reserve);
    if (n != null) {
      const bar = progress(n, max, "Pi context window occupancy");
      bar.classList.toggle("is-near-limit", n >= (trigger ?? 0.9 * max));
      meter.append(bar);
    }
    if (trigger != null && n != null) {
      const marker = el("span", undefined, "context-meter-mark");
      marker.style.left = `${(100 * trigger) / max}%`;
      marker.setAttribute("aria-hidden", "true");
      meter.append(marker);
    }
    nodes.push(meter);
    if (n != null)
      nodes.push(
        el(
          "p",
          n > max ? `${tokens(n - max)} tokens over Pi’s window estimate` : `${tokens(max - n)} tokens left in Pi’s window estimate`,
          "context-meta",
        ),
      );
    if (trigger != null)
      nodes.push(
        el("p", `Configured Pi auto-compaction threshold: ${tokens(trigger)} tokens. Extensions can override it.`, "context-meta"),
      );
  }
  if (n == null)
    nodes.push(el("p", "Pi may not have a token estimate until the next model response, such as after compaction.", "context-meta"));
  if (acp?.status === "available") {
    const folded = acp.folded.reduce((acc, b) => acc + b.tokens, 0);
    const active = acp.folded.reduce((acc, b) => acc + b.blocks, 0);
    const note = el(
      "p",
      `ACP sidecar: ≈${tokens(folded)} source tokens covered by ${active} active ${active === 1 ? "block" : "blocks"}`,
      "context-folded",
    );
    nodes.push(
      note,
      el("p", `${acp.folded.map(b => `T${b.tier}: ${b.blocks}`).join(" · ")}. ACP estimate; not additive to Pi’s window.`, "context-meta"),
    );
    if (acp.latest?.percent != null)
      nodes.push(
        el(
          "p",
          `Last ACP ${acp.latest.emergency ? "emergency " : ""}nudge: ${acp.latest.percent}% of ACP input budget · ${day(acp.latest.at)} ${time(acp.latest.at)}`,
          "context-meta",
        ),
      );
  } else if (acp)
    nodes.push(
      el("p", acp.status === "unsupported" ? "ACP sidecar schema is not supported." : "ACP fold metadata is unavailable.", "context-meta"),
    );

  if (acp) {
    const ratio = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 2 });
    nodes.push(
      el("h3", "ACP input budget", "context-subhead"),
      el(
        "p",
        "Live effective window and threshold token counts: unavailable. Pi’s window above may differ; check /acp for ACP’s current budget.",
        "context-meta",
      ),
      ...(thresholds
        ? [
            list([
              ["Configured forced nudge", ratio.format(thresholds.nudge)],
              ["Configured emergency truncation", ratio.format(thresholds.emergency)],
            ]),
            el(
              "p",
              "File settings or documented defaults, as percentages of ACP’s input budget. Not verified against live ACP state.",
              "context-meta",
            ),
          ]
        : [el("p", "Configured thresholds: unavailable.", "context-meta")]),
    );
  }

  const groups = [...breakdown.groups].sort((a, b) => b.tokens - a.tokens);
  const total = groups.reduce((sum, g) => sum + g.tokens, 0);
  const bar = stack(
    groups.map(g => [roleColors[g.role] ?? "other", g.tokens]),
    total,
  );
  const composition = document.createDocumentFragment();
  composition.append(el("p", `${sourceText(breakdown.source, breakdown.at, acp)}.`, "context-meta"));
  composition.append(
    el(
      "p",
      `≈${tokens(total)} text tokens. A character-based estimate, excluding images and provider formatting; not the occupancy measurement.`,
      "context-meta",
    ),
  );
  if (bar) composition.append(bar);
  composition.append(
    groups.length
      ? list(
          groups.map(g => [
            swatch(`${roleName(g.role)} · ${format.format(g.messages)} msg`, roleColors[g.role] ?? "other"),
            `≈${tokens(g.tokens)} tokens${total > 0 ? ` · ${pct(g.tokens / total)}` : ""}`,
          ]),
        )
      : el("p", "No context messages."),
  );
  if (breakdown.largest.length) {
    composition.append(el("h3", "Largest messages", "context-subhead"));
    composition.append(
      list(
        breakdown.largest.map(message => [
          `${roleName(message.role)}${message.tool ? ` · ${message.tool}` : ""}${message.at == null ? "" : ` · ${day(message.at)} ${time(message.at)}`}`,
          `≈${tokens(message.tokens)} tokens`,
        ]),
      ),
    );
  }
  const stats = el("div", undefined, "context-totals");
  for (const [label, value] of [
    ["Recorded cost", measured(summary.cost, dollars)],
    ["Requests", format.format(summary.requests)],
    ["Cache read share", summary.hit == null ? "Unknown" : pct(summary.hit)],
    ["Cache writes", measured(summary.write, tokens)],
    ["Output tokens", measured(summary.output, tokens)],
    ["Highest known turn cost", summary.peak ? measured(summary.peak.cost, dollars) : "Unknown"],
  ]) {
    const group = el("div");
    group.append(el("strong", value), el("p", label, "context-meta"));
    stats.append(group);
  }
  const note = [
    summary.estimated ? "Includes estimates from model prices." : "",
    summary.operations ? `Includes ${summary.operations} separately logged ${summary.operations === 1 ? "operation" : "operations"}.` : "",
    summary.cost.missing ? `${summary.cost.missing} entries have unknown cost.` : "",
    summary.prompt.missing ? "Cache share uses entries with complete prompt counts." : "",
  ]
    .filter(Boolean)
    .join(" ");
  $("workspace").textContent = [workspace, model?.name || model?.id].filter(Boolean).join(" · ");
  $("occupancy").replaceChildren(...nodes);
  $("composition").replaceChildren(composition);
  $("totals").replaceChildren(stats, ...(note ? [el("p", note, "context-meta")] : []));
  paintCache(summary.cache, acp, breakdown.candidates);
}
const cacheSignalLabels = {
  first: "No earlier request with known prompt usage",
  model: "Model change",
  compact: "After compaction",
  fold: "After ACP fold",
  gap: "Gap of at least 5 minutes between known requests",
  multiple: "Multiple signals",
  unknown: "No clear signal or incomplete usage",
};
function paintCache(cache, acp, candidates) {
  const cacheCost = ({ value, missing }) => (value == null ? "Unknown" : `${dollars(value)}${missing ? " known (partial)" : ""}`);
  const nodes = [
    list([
      ["Uncached input + cache writes (Pi price estimates)", cacheCost(cache.cost)],
      ["Miss cost by cause (new input, fold re-pay, expiry)", "Unknown"],
    ]),
    el(
      "p",
      "Pi records price estimates by usage type, not by miss cause. Cache counters do not say which input missed or why.",
      "context-meta",
    ),
  ];
  if (cache.groups.length)
    nodes.push(
      el("h3", "Request costs by timing signal, not cause", "context-subhead"),
      el(
        "p",
        "Groups show available uncached input and write estimates on those requests, not costs attributed to the signal. Each request appears in at most one group.",
        "context-meta",
      ),
      list(
        cache.groups.map(({ signal, requests, cost }) => [
          `${cacheSignalLabels[signal]} · ${format.format(requests)} ${requests === 1 ? "request" : "requests"}`,
          cacheCost(cost),
        ]),
      ),
    );
  if (acp) {
    nodes.push(
      el(
        "p",
        "Fold payback: unavailable. Adjacent prompt counts do not isolate summary-generation cost or the cost of requests without the fold. ACP’s acp_cache tool provides its own reconciliation.",
        "context-meta",
      ),
      el("h3", "What to review for compression", "context-subhead"),
    );
    if (candidates?.length) {
      nodes.push(
        el(
          "p",
          "Largest tool outputs from before the latest user message in the last context-hook capture. Text-size estimates, not ACP eligibility or potential savings.",
          "context-meta",
        ),
        list(
          candidates.map(message => [
            `${roleName(message.role)}${message.tool ? ` · ${message.tool}` : ""}${message.at == null ? "" : ` · ${day(message.at)} ${time(message.at)}`}`,
            `≈${tokens(message.tokens)} text tokens`,
          ]),
        ),
      );
    } else {
      nodes.push(
        el(
          "p",
          candidates
            ? "No earlier tool outputs in the last context-hook capture."
            : "Suggestions unavailable until the next context-hook capture.",
          "context-meta",
        ),
      );
    }
    nodes.push(el("p", "For ACP’s compressible ranges, see /acp or the acp_status tool in Pi.", "context-meta"));
  }
  $("cache").replaceChildren(...nodes);
}
function requestStats(request) {
  return list([
    ...requestMetrics.map(([key, label]) => [
      swatch(label, key),
      `${tokens(request[key])}${request.cost[key] == null ? "" : ` · ${dollars(request.cost[key])} est.`}`,
    ]),
    [request.cost.billed ? "Provider-reported total" : "Estimated total cost", dollars(request.cost.total)],
    ["Cache read share", request.prompt === 0 ? "Not applicable" : (hitRate(request) ?? "Unknown")],
    ...(request.reasoning == null ? [] : [["Reasoning (included in output)", tokens(request.reasoning)]]),
    ...(request.write1h == null ? [] : [["One-hour writes (included in writes)", tokens(request.write1h)]]),
  ]);
}
const boundaryLabels = { model: "Model selection", compact: "Compaction", warm: "Cache warm", fold: "ACP fold", nudge: "ACP nudge" };
const boundarySymbols = { model: "◆", compact: "▲", warm: "●", fold: "◇", nudge: "▽" };
let showAllMarks = false;
let chartCursor;
let selectedEvent;
function paintChart(history, max) {
  const target = $("timeline-chart");
  const events = history
    .flatMap(item => (item.kind === "turn" ? item.requests.map((request, index) => ({ ...request, kind: "request", index })) : [item]))
    .sort((a, b) => a.order - b.order);
  const items = showAllMarks ? events : events.slice(-36);
  const activeEvent = items.some(item => item.id === chartCursor) ? chartCursor : items.at(-1)?.id;
  if (!items.length) {
    target.replaceChildren();
    return;
  }
  const width = 20 * Math.max(12, items.length);
  const step = width / items.length;
  const height = 116;
  const graph = svg("svg", {
    class: "context-graph",
    viewBox: `0 0 ${width} ${height}`,
    preserveAspectRatio: "none",
    role: "group",
    "aria-label": "Requests and session events, oldest on the left. Use arrow keys to browse, then Enter or Space to jump to details.",
  });
  for (const y of [1, height / 2, height - 1]) graph.append(svg("line", { x1: 0, x2: width, y1: y, y2: y, class: "context-gridline" }));
  items.forEach((item, i) => {
    const x = i * step + step / 2;
    const group = svg("g", {
      role: "button",
      tabindex: item.id === activeEvent ? 0 : -1,
      class: "context-chart-link",
      "data-event": item.id,
    });
    group.dataset.selected = String(selectedEvent === item.id);
    const label = svg("title");
    const size = item.kind === "request" ? measure(item) : null;
    const description =
      item.kind !== "request"
        ? boundaryLabels[item.kind]
        : [
            item.index ? `Follow-up ${item.index}` : "First request",
            size == null ? "Total usage unavailable" : unitValue(size),
            ...(costMode() ? [] : requestMetrics.map(([key, name]) => `${name} ${tokens(item[key])}`)),
          ].join(" · ");
    label.textContent = `${description} · ${day(item.at)} ${time(item.at)}`;
    group.setAttribute("aria-label", label.textContent);
    group.append(label, svg("rect", { x: i * step, width: step, height, class: "context-chart-hit" }));
    const activate = () => {
      const row = $(`event-${item.id}`);
      if (!row) return;
      const details = row.closest("details");
      if (details) details.open = true;
      chartCursor = selectedEvent = item.id;
      graph.querySelector('[tabindex="0"]')?.setAttribute("tabindex", "-1");
      group.setAttribute("tabindex", "0");
      if (graph.querySelector('[data-selected="true"]')) graph.querySelector('[data-selected="true"]').dataset.selected = "false";
      group.dataset.selected = "true";
      $("timeline").querySelector(".context-selected")?.classList.remove("context-selected");
      row.classList.add("context-selected");
      row.focus({ preventScroll: true });
      row.scrollIntoView({ block: "center" });
    };
    group.addEventListener("click", activate);
    group.addEventListener("focus", () => {
      chartCursor = item.id;
      graph.querySelector('[tabindex="0"]')?.setAttribute("tabindex", "-1");
      group.setAttribute("tabindex", "0");
    });
    group.addEventListener("keydown", event => {
      const node =
        event.key === "ArrowLeft"
          ? group.previousElementSibling
          : event.key === "ArrowRight"
            ? group.nextElementSibling
            : event.key === "Home"
              ? graph.querySelector("[data-event]")
              : event.key === "End"
                ? graph.lastElementChild
                : null;
      if (node?.hasAttribute("data-event")) {
        event.preventDefault();
        node.focus();
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activate();
      }
    });
    if (item.kind !== "request") {
      group.append(svg("line", { x1: x, x2: x, y1: 15, y2: height, class: "context-event", "data-color": item.kind }));
      const shape = {
        model: `M${x} 3l3 4-3 4-3-4Z`,
        compact: `M${x} 3l4 8h-8Z`,
        warm: `M${x - 3} 7a3 4 0 1 0 6 0a3 4 0 1 0 -6 0Z`,
        fold: `M${x} 2l4 5-4 5-4-5Z`,
        nudge: `M${x - 4} 3h8l-4 8Z`,
      }[item.kind];
      group.append(svg("path", { d: shape, class: "context-event-marker", "data-color": item.kind }));
    } else if (size == null) {
      group.append(svg("path", { d: `M${x - 3} ${height - 9}l6 6m0-6-6 6`, class: "context-unknown" }));
    } else if (size === 0) {
      group.append(svg("path", { d: `M${x - 2} ${height - 4}h4`, class: "context-zero" }));
    } else {
      let y = height - 1;
      for (const [key, value] of segmentsFor(item)) {
        const barHeight = ((height - 2) * value) / max;
        y -= barHeight;
        if (barHeight > 0)
          group.append(svg("rect", { x: x - 6, y, width: 12, height: Math.max(0.5, barHeight - 0.65), "data-color": key }));
      }
    }
    if (item.kind === "request" && !item.index)
      group.append(svg("path", { d: `M${x - 8} ${height - 1}v-8`, class: "context-first-request" }));
    graph.append(group);
  });
  const scale = el("div", undefined, "context-axis");
  scale.setAttribute("aria-hidden", "true");
  for (const value of [max, max / 2, 0]) scale.append(el("span", costMode() ? dollars(value) : compact.format(value)));
  const plot = el("div", undefined, "context-plot");
  const scroll = el("div", undefined, "context-plot-scroll");
  graph.style.minWidth = `${Math.max(288, items.length * 20)}px`;
  scroll.append(graph);
  plot.append(scale, scroll);
  const caption = el("div", undefined, "context-chart-caption");
  caption.append(
    el("span", "Earlier"),
    el(
      "span",
      `${items.length === events.length ? "" : "Last "}${items.length} ${items.length === 1 ? "event" : "events"}`,
      "context-chart-count",
    ),
    el("span", "Most recent"),
  );
  const legend = el("div", undefined, "context-legend");
  legend.append(...requestMetrics.map(([key, label]) => swatch(label, key)));
  for (const kind of Object.keys(boundaryLabels))
    if (items.some(item => item.kind === kind)) {
      const marker = el("span", undefined, "context-key");
      const mark = el("span", boundarySymbols[kind], "context-event-key");
      mark.dataset.color = kind;
      mark.setAttribute("aria-hidden", "true");
      marker.append(mark, document.createTextNode(boundaryLabels[kind]));
      legend.append(marker);
    }
  if (items.some(item => item.kind === "request" && measure(item) == null)) legend.append(el("span", "× Usage unavailable"));
  if (items.some(item => item.kind === "request" && measure(item) === 0))
    legend.append(el("span", costMode() ? "— Zero cost" : "— Zero tokens"));
  if (costMode() && items.some(item => item.kind === "request" && segmentsFor(item).some(([key]) => key === "billed")))
    legend.append(swatch("Total without matching breakdown", "billed"));
  if (items.some(item => item.kind === "request" && !item.index)) legend.append(el("span", "│ First request in turn"));
  const oldScroll = target.querySelector(".context-plot-scroll");
  const oldLeft = oldScroll?.getBoundingClientRect().left;
  const oldMark = oldScroll && [...oldScroll.querySelectorAll("[data-event]")].find(node => node.getBoundingClientRect().right > oldLeft);
  const oldOffset = oldMark?.getBoundingClientRect().left - oldLeft;
  const atEnd = !oldScroll || oldScroll.scrollLeft + oldScroll.clientWidth >= oldScroll.scrollWidth - 2;
  const oldFocus = target.contains(document.activeElement) ? document.activeElement : null;
  const toggle = el("button", showAllMarks ? "Show recent marks" : `Show all ${events.length} marks`, "btn");
  toggle.type = "button";
  toggle.dataset.chartToggle = "";
  toggle.addEventListener("click", () => {
    showAllMarks = !showAllMarks;
    preserveReading(() => paintChart(history, max));
  });
  target.replaceChildren(plot, caption, legend, ...(events.length > 36 ? [toggle] : []));
  const marks = [...graph.querySelectorAll("[data-event]")];
  const anchor = !atEnd && marks.find(mark => mark.dataset.event === oldMark?.dataset.event);
  scroll.scrollLeft = anchor
    ? anchor.getBoundingClientRect().left - scroll.getBoundingClientRect().left - oldOffset
    : atEnd
      ? scroll.scrollWidth
      : 0;
  if (oldFocus?.dataset.event)
    (marks.find(mark => mark.dataset.event === oldFocus.dataset.event) ?? marks.at(-1))?.focus({ preventScroll: true });
  else if (oldFocus?.hasAttribute("data-chart-toggle") && events.length > 36) toggle.focus({ preventScroll: true });
}
const storageKey = `pi.context.reading:${document.querySelector("meta[name=pi-session]")?.content ?? "session"}`;
function readPosition() {
  try {
    return JSON.parse(sessionStorage.getItem(storageKey)) ?? {};
  } catch {
    return {};
  }
}
const saved = readPosition();
const openTurns = new Set(Array.isArray(saved.turns) ? saved.turns : []);
let restoreScroll = Number.isFinite(saved.scroll) ? saved.scroll : undefined;
function savePosition() {
  try {
    sessionStorage.setItem(storageKey, JSON.stringify({ turns: [...openTurns].slice(-300), scroll: window.scrollY }));
  } catch {
    /* Storage may be disabled. */
  }
}
function preserveReading(update) {
  const y = Math.max(0, document.querySelector(".top").getBoundingClientRect().bottom) + 4;
  let anchor, offset;
  // Choose the deepest visible reading row crossing the header, or the next visible row.
  for (const node of document.querySelectorAll("main > section[id], main [data-anchor]")) {
    if (!node.getClientRects().length) continue;
    const rect = node.getBoundingClientRect();
    if (rect.bottom <= y || rect.top >= innerHeight) continue;
    if (!anchor || (rect.top <= y ? offset > 0 || rect.top - y >= offset : offset > 0 && rect.top - y < offset)) {
      anchor = node;
      offset = rect.top - y;
    }
  }
  try {
    update();
  } finally {
    if (anchor?.isConnected && window.scrollY > 0) window.scrollBy(0, anchor.getBoundingClientRect().top - y - offset);
  }
}
function reconcile(parent, nodes) {
  const wanted = new Set(nodes);
  for (const child of [...parent.children]) if (!wanted.has(child)) child.remove();
  let current = parent.firstElementChild;
  for (const node of nodes) {
    if (node === current) current = current.nextElementSibling;
    else parent.insertBefore(node, current);
  }
}
const renderKeys = new WeakMap();
function renderRow(node, key, update) {
  if (renderKeys.get(node) !== key) {
    update();
    renderKeys.set(node, key);
  }
  return node;
}
const missLabels = {
  first: "No earlier matching request",
  model: "Model changed",
  compact: "After compaction",
  fold: "After ACP fold",
  gap: "Possible expiry or eviction",
  unknown: "New tokens or cache miss",
};
function missChips(request) {
  if (!request.miss) return null;
  const row = el("div", undefined, "context-miss");
  row.append(el("span", "Possible contributors:", "context-meta"));
  for (const reason of request.miss.reasons)
    row.append(el("span", `${missLabels[reason]}${reason === "gap" ? ` · ${duration(request.miss.gap)} gap` : ""}`, "context-chip"));
  row.title = "Inferred from recorded requests and events, not a provider cache diagnosis.";
  return row;
}
const modelName = item => `${item.provider}/${item.model}`;
function boundaryDetail(item) {
  switch (item.kind) {
    case "model":
      return `${item.previous ? `${modelName(item.previous)} → ` : ""}${modelName(item)}`;
    case "compact":
      return [
        `${tokens(item.tokensBefore)} tokens before`,
        item.nextPrompt == null ? "next prompt not measured" : `${tokens(item.nextPrompt)} tokens on next measured prompt`,
        item.usage?.cost.total == null ? null : dollars(item.usage.cost.total),
      ]
        .filter(Boolean)
        .join(" · ");
    case "warm":
      return `${modelName(item)} · ${tokens(item.usage.read)} tokens read · ${dollars(item.usage.cost.total)}`;
    case "fold":
      return [
        `${item.blocks} ${item.blocks === 1 ? "block" : "blocks"}`,
        item.tiers.map(t => `T${t}`).join("/"),
        `≈${tokens(item.tokens)} source tokens covered (ACP estimate)`,
        item.prompts
          ? `Adjacent requests: ${tokens(item.prompts.before)} → ${tokens(item.prompts.after)} prompt tokens (not fold savings)`
          : "Adjacent prompt comparison unavailable",
        "Payback unavailable",
      ].join(" · ");
    case "nudge":
      return [
        item.emergency ? "Emergency" : null,
        item.percent == null ? null : `${item.percent}% of ACP input budget`,
        item.tier == null ? null : `T${item.tier}`,
      ]
        .filter(Boolean)
        .join(" · ");
    default:
      return "";
  }
}
function paintTimeline({ items, total }) {
  const peak = items.reduce(
    (n, item) => (item.kind === "turn" ? item.requests.reduce((max, r) => Math.max(max, measure(r) ?? 0), n) : n),
    0,
  );
  const unit = peak > 0 ? 10 ** Math.floor(Math.log10(peak)) : costMode() ? 0.01 : 1;
  const max = peak > 0 ? Math.ceil(peak / unit) * unit : unit;
  paintChart(items, max);
  const target = $("timeline");
  const existing = new Map([...target.children].map(node => [node.dataset.id, node]));
  const nodes = [];
  const row = (id, tag, className) => {
    const node = existing.get(id) ?? el(tag, undefined, className);
    node.dataset.id = id;
    return node;
  };
  if (!total || items.length < total) {
    const notice = !total ? "No requests or session events yet." : `Showing the most recent ${items.length} of ${total} timeline rows.`;
    const node = row("notice", "p", "context-muted");
    nodes.push(
      renderRow(node, notice, () => {
        node.textContent = notice;
      }),
    );
  }
  let lastDay;
  const dayDividers = new Map();
  for (const item of [...items].reverse()) {
    const currentDay = day(item.at);
    if (currentDay !== lastDay) {
      const occurrence = (dayDividers.get(currentDay) ?? 0) + 1;
      dayDividers.set(currentDay, occurrence);
      const node = row(`day:${currentDay}:${occurrence}`, "p", "context-day");
      node.textContent = currentDay;
      nodes.push(node);
      lastDay = currentDay;
    }
    if (item.kind !== "turn") {
      const event = row(item.id, "p", "context-boundary");
      event.id = `event-${item.id}`;
      event.dataset.anchor = "";
      event.tabIndex = -1;
      event.classList.toggle("context-selected", selectedEvent === item.id);
      nodes.push(
        renderRow(event, JSON.stringify(item), () => {
          const badge = el("strong", `${boundarySymbols[item.kind]} ${boundaryLabels[item.kind]}`, "context-event-key");
          badge.dataset.color = item.kind;
          const detail = boundaryDetail(item);
          event.replaceChildren(badge, document.createTextNode(detail ? ` · ${detail} · ` : " · "), dated(item.at));
        }),
      );
      continue;
    }
    const details = row(item.id, "details", "context-turn");
    let head = details.firstElementChild;
    if (!head) {
      details.open = openTurns.has(item.id);
      details.addEventListener("toggle", () => {
        if (details.open) openTurns.add(item.id);
        else openTurns.delete(item.id);
      });
      head = el("summary");
      head.dataset.anchor = "";
      details.append(head, el("div", undefined, "context-requests"));
    }
    renderRow(head, JSON.stringify([item.at, item.requests.length, item.totals, item.duration]), () => {
      const t = item.totals,
        count = item.requests.length;
      head.replaceChildren(dated(item.at), document.createTextNode(` · ${count} ${count === 1 ? "request" : "requests"}`));
      if (count)
        head.append(
          el(
            "span",
            [
              `${measured(t.processed, tokens)}${t.processed.value == null ? " token total" : " tokens processed"}`,
              measured(t.cost, dollars),
              t.hit == null ? null : `${pct(t.hit)} cache read${t.prompt.missing ? " (partial)" : ""}`,
              item.duration == null ? null : `${duration(item.duration)} elapsed`,
            ]
              .filter(Boolean)
              .join(" · "),
            "context-turn-stats",
          ),
        );
    });
    const requests = details.lastElementChild;
    const prior = new Map([...requests.children].map(node => [node.id, node]));
    const children = item.requests.map((request, index) => {
      const id = `event-${request.id}`;
      const node = prior.get(id) ?? el("section", undefined, "context-request");
      node.id = id;
      node.dataset.anchor = "";
      node.tabIndex = -1;
      node.classList.toggle("context-selected", selectedEvent === request.id);
      return renderRow(node, JSON.stringify([request, index, costMode(), max]), () => {
        const desc = el("p", `${modelName(request)} · ${request.status} · Recorded `, "context-meta");
        desc.append(dated(request.at));
        if (request.duration != null) desc.append(` · ${duration(request.duration)} response`);
        const bar = measure(request) == null ? null : stack(segmentsFor(request), max);
        node.replaceChildren(
          el("strong", index ? `Follow-up ${index}` : "First request"),
          desc,
          ...[bar, missChips(request)].filter(Boolean),
          requestStats(request),
        );
      });
    });
    if (!children.length) children.push(prior.get("") ?? el("p", "No recorded model response.", "context-muted"));
    reconcile(requests, children);
    nodes.push(details);
  }
  const active = target.contains(document.activeElement) ? document.activeElement : null;
  reconcile(target, nodes);
  if (active?.isConnected && active !== document.activeElement) active.focus({ preventScroll: true });
}
$("timeline-unit").addEventListener("change", () => {
  if (lastUsage) preserveReading(() => paintTimeline(lastUsage.result.timeline));
});

let grant,
  lastUsage,
  lastContent,
  disposed = false,
  generation = 0,
  polling = false,
  updatedAt,
  timer;
function clearPreviews() {
  const prior = grant;
  grant = undefined;
  lastContent = undefined;
  $("previews").replaceChildren();
  inspectionState();
  return prior;
}
async function disable(prior) {
  if (prior) await api("context/inspection", { body: { enabled: false, grant: prior }, keepalive: true }).catch(() => {});
}
async function loadPreviews(current) {
  const data = await api("context/content", { grant: current });
  if (grant !== current || disposed) return;
  const key = JSON.stringify(data);
  if (key === lastContent) return;
  const target = $("previews");
  const prior = new Map([...target.children].map(node => [node.dataset.id, node]));
  const intro = prior.get(undefined) ?? el("p", undefined, "context-meta");
  const nodes = [intro];
  const focused = target.contains(document.activeElement) ? document.activeElement : null;
  preserveReading(() => {
    intro.textContent = `${sourceText(data.source, data.at, data.acp)} · ${data.messages.length} most recent of ${data.total} messages`;
    data.messages.forEach(message => {
      const details = prior.get(message.id) ?? el("details", undefined, "context-preview");
      details.dataset.id = message.id;
      details.dataset.anchor = "";
      nodes.push(
        renderRow(details, JSON.stringify(message), () => {
          const head = details.firstElementChild ?? el("summary");
          const text = details.lastElementChild ?? el("pre");
          head.textContent = `${roleName(message.role)}${message.tool ? ` · ${message.tool}` : ""} · ≈${tokens(message.tokens)} tokens${message.truncated ? " · truncated" : ""}`;
          if (message.at != null) head.append(" · ", day(message.at), " ", dated(message.at));
          text.textContent = message.text || "(No previewable text)";
          if (!head.parentNode) details.append(head, text);
        }),
      );
    });
    reconcile(target, nodes);
    if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
  });
  lastContent = key;
}
$("inspect").addEventListener("click", async () => {
  if ($("inspect").getAttribute("aria-disabled") === "true") return;
  const clickedAt = generation;
  $("inspect").setAttribute("aria-disabled", "true");
  try {
    if (grant) {
      void disable(clearPreviews());
      inspectionState("Inspection stopped. Previews cleared.");
    } else {
      const result = await api("context/inspection", { body: { enabled: true } });
      if (disposed || generation !== clickedAt) {
        await disable(result.grant);
        return;
      }
      grant = result.grant;
      inspectionState("Loading previews…");
      await refreshPreviews(grant);
    }
  } catch (error) {
    if (!disposed && generation === clickedAt) inspectionState(`Could not start inspection: ${error.message}`);
  } finally {
    $("inspect").removeAttribute("aria-disabled");
  }
});
async function refreshPreviews(current) {
  try {
    await loadPreviews(current);
    if (grant === current && !disposed) inspectionState();
  } catch (error) {
    if (grant !== current || disposed) return;
    if (error.status === 403 || error.status === 401) {
      void disable(clearPreviews());
      inspectionState("Inspection stopped: access is no longer valid. Enable it again to see previews.");
    } else inspectionState(`Previews could not update; retrying. ${error.message}`);
  }
}
function unavailable(message) {
  for (const id of ["occupancy", "composition", "totals", "cache", "timeline"]) $(id).replaceChildren(el("p", message, "context-muted"));
  $("timeline-chart").replaceChildren();
}
function freshness(stale) {
  document.body.classList.toggle("context-stale", stale && updatedAt != null);
  $("updated").textContent =
    updatedAt == null ? "No successful update yet" : `${stale ? "Stale · " : ""}Updated ${new Date(updatedAt).toLocaleTimeString()}`;
}
async function poll() {
  if (disposed || document.hidden || polling) return;
  clearTimeout(timer);
  const startedAt = generation;
  const cancelled = () => disposed || generation !== startedAt;
  polling = true;
  $("refresh").setAttribute("aria-disabled", "true");
  try {
    let result;
    try {
      result = await api("context/usage");
    } catch (error) {
      if (cancelled()) return;
      connection(false);
      freshness(true);
      if (!lastUsage) unavailable("Unavailable while offline.");
      showError(error instanceof TypeError ? "Could not connect. Open the current /dashboard URL from Pi." : error.message);
      if (grant) inspectionState("Connection lost; previews will retry when Pi returns.");
      return;
    }
    if (cancelled()) return;
    connection(true);
    try {
      const key = JSON.stringify(result);
      if (key !== lastUsage?.key) {
        if (!Array.isArray(result.timeline?.items)) throw new Error("Missing timeline data.");
        const timeline = JSON.stringify(result.timeline);
        preserveReading(() => {
          const current = JSON.stringify([
            result.workspace,
            result.model,
            result.occupancy,
            result.breakdown,
            result.summary,
            result.acp,
            result.thresholds,
          ]);
          if (current !== lastUsage?.current) paintCurrent(result);
          if (timeline !== lastUsage?.timeline) paintTimeline(result.timeline);
          lastUsage = { key, timeline, current, result };
        });
        if (restoreScroll != null) {
          window.scrollTo(0, restoreScroll);
          restoreScroll = undefined;
        }
      }
      updatedAt = Date.now();
      freshness(false);
      showError("");
    } catch (error) {
      freshness(true);
      if (!lastUsage) unavailable("Pi connected, but Context data could not be displayed.");
      showError(`Could not display Context data: ${error.message}`);
    }
    if (grant && !document.hidden) await refreshPreviews(grant);
  } finally {
    polling = false;
    $("refresh").removeAttribute("aria-disabled");
    if (!disposed && !document.hidden) timer = setTimeout(poll, generation === startedAt ? pacing.pollMs : 0);
  }
}
$("refresh").addEventListener("click", () => void poll());
document.addEventListener("visibilitychange", () => {
  clearTimeout(timer);
  if (!document.hidden) void poll();
});
window.addEventListener("pagehide", () => {
  savePosition();
  disposed = true;
  generation++;
  clearTimeout(timer);
  void disable(clearPreviews());
});
window.addEventListener("pageshow", event => {
  if (event.persisted) {
    disposed = false;
    void poll();
  }
});
let configuredTheme = defaultUiTheme;
let preferredTheme = choice(uiThemes, readPreferences().theme);
const themeSelect = $("theme");
function applyAppearance() {
  applyUiTheme(preferredTheme || configuredTheme);
  themeSelect.options[0].text = `Pi default (${uiThemes[configuredTheme]})`;
  themeSelect.value = preferredTheme;
}
themeSelect.append(new Option("", ""), ...Object.entries(uiThemes).map(([value, label]) => new Option(label, value)));
$("appearance").addEventListener("click", () => $("appearance-dialog").showModal());
$("appearance-dialog").addEventListener("close", () => $("appearance").focus());
themeSelect.addEventListener("change", () => {
  preferredTheme = themeSelect.value;
  writePreference("theme", preferredTheme);
  applyAppearance();
});
osTheme.addEventListener("change", applyAppearance);
window.addEventListener("storage", event => {
  if (event.key !== preferenceKey && event.key !== null) return;
  preferredTheme = choice(uiThemes, readPreferences().theme);
  applyAppearance();
});
applyAppearance();
void api("appearance")
  .then(defaults => {
    configuredTheme = choice(uiThemes, defaults?.theme) || defaultUiTheme;
    if (Number.isFinite(defaults?.pollMs)) pacing = { ...pacing, pollMs: defaults.pollMs };
    if (Number.isFinite(defaults?.requestTimeoutMs)) pacing = { ...pacing, requestTimeoutMs: defaults.requestTimeoutMs };
    applyAppearance();
  })
  .catch(() => {});
void poll();
