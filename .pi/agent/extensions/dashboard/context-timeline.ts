import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { count, date, record, type createAcpReader } from "./context-acp.ts";

const add = (...values: (number | null)[]) => (values.some(v => v === null) ? null : values.reduce<number>((a, b) => a + (b ?? 0), 0));
function usage(value: unknown) {
  const { input: i, output: o, cacheRead, cacheWrite, reasoning, cacheWrite1h, cost } = record(value);
  const input = count(i),
    output = count(o),
    read = count(cacheRead),
    write = count(cacheWrite);
  const c = record(cost);
  return {
    input,
    output,
    read,
    write,
    prompt: add(input, read, write),
    reasoning: count(reasoning),
    write1h: count(cacheWrite1h),
    cost: {
      input: count(c.input),
      output: count(c.output),
      read: count(c.cacheRead),
      write: count(c.cacheWrite),
      total: count(c.total),
      billed: c.totalFromProvider === true,
    },
  };
}
type Usage = ReturnType<typeof usage>;
type Model = { provider: string; model: string };
type Recorded = { id: string; at: number | null; order: number };
type Reason = "first" | "model" | "compact" | "fold" | "gap" | "unknown";
type CacheSignal = Reason | "multiple";
type Request = Recorded &
  Model &
  Usage & {
    status: string;
    startedAt: number | null;
    duration: number | null;
    miss: { reasons: Reason[]; gap: number | null } | null;
  };
type Turn = Recorded & { kind: "turn"; requests: Request[] };
type Boundary = Recorded &
  (
    | (Model & { kind: "model"; previous: Model | null })
    | { kind: "compact"; tokensBefore: number | null; nextPrompt: number | null; usage: Usage | null }
    | { kind: "warm"; provider: string; model: string; usage: Usage }
    | { kind: "fold"; blocks: number; tokens: number; tiers: number[]; prompts: { before: number; after: number } | null }
    | { kind: "nudge"; emergency: boolean; percent: number | null; tier: number | null }
  );
type AcpInput = ReturnType<ReturnType<typeof createAcpReader>>;

function totalCounters(rows: readonly (number | null)[]) {
  const values = rows.filter(v => v !== null);
  return { value: values.length || !rows.length ? values.reduce((a, b) => a + b, 0) : null, missing: rows.length - values.length };
}
function totals(rows: Usage[]) {
  const [input, output, read, write, prompt, processed] = [
    (r: Usage) => r.input,
    (r: Usage) => r.output,
    (r: Usage) => r.read,
    (r: Usage) => r.write,
    (r: Usage) => r.prompt,
    (r: Usage) => add(r.prompt, r.output),
  ].map(metric => totalCounters(rows.map(metric)));
  // The cache share uses only rows with a known denominator and cache-read count.
  const measured = rows.filter(r => r.prompt !== null && r.read !== null);
  const measuredPrompt = measured.reduce((acc, r) => acc + (r.prompt ?? 0), 0);
  const hit = measuredPrompt > 0 ? measured.reduce((acc, r) => acc + (r.read ?? 0), 0) / measuredPrompt : null;
  return {
    input: input!,
    output: output!,
    read: read!,
    write: write!,
    prompt: prompt!,
    processed: processed!,
    hit,
    cost: totalCounters(rows.map(r => r.cost.total)),
    estimated: rows.filter(r => r.cost.total !== null && !r.cost.billed).length,
  };
}
function elapsed(start: number | null, end: number | null) {
  return start !== null && end !== null && end >= start ? end - start : null;
}

export function buildTimeline(entries: readonly SessionEntry[], acp: AcpInput = null) {
  const items: (Turn | Boundary)[] = [];
  const requests: Request[] = [];
  const otherUsage: Usage[] = [];
  const calls = new Map<string, number>();
  const positions = new Map<string, number>();
  let turn: Turn | undefined;
  let model: Model | null = null;
  const start = (recorded: Recorded) => {
    turn = { kind: "turn", ...recorded, requests: [] };
    items.push(turn);
    return turn;
  };
  for (const [order, entry] of entries.entries()) {
    const base = { id: entry.id, at: date(Date.parse(entry.timestamp)), order };
    positions.set(entry.id, order);
    if (entry.type === "model_change") {
      const next: Model = { provider: entry.provider, model: entry.modelId };
      if (model?.provider !== next.provider || model.model !== next.model) items.push({ kind: "model", ...base, ...next, previous: model });
      model = next;
    } else if (entry.type === "compaction") {
      const summaryUsage = entry.usage ? usage(entry.usage) : null;
      if (summaryUsage) otherUsage.push(summaryUsage);
      items.push({ kind: "compact", ...base, tokensBefore: count(entry.tokensBefore), nextPrompt: null, usage: summaryUsage });
    } else if (entry.type === "branch_summary" && entry.usage) otherUsage.push(usage(entry.usage));
    else if (entry.type === "usage") {
      const extra = usage(entry.usage);
      otherUsage.push(extra);
      if (entry.kind === "cache_warm") items.push({ kind: "warm", ...base, provider: entry.provider, model: entry.model, usage: extra });
    } else if (entry.type === "custom" && entry.customType === "acp-nudge") {
      const { text } = record(entry.data);
      // Show only the documented audit line's numeric/boolean prefix; the rest can contain text or refs.
      const match = typeof text === "string" ? /^\[ACP nudge\]( EMERGENCY)? (\d+)% · T([123])(?: · |$)/.exec(text) : null;
      items.push({
        kind: "nudge",
        ...base,
        emergency: !!match?.[1],
        percent: match ? count(Number(match[2])) : null,
        tier: match ? Number(match[3]) : null,
      });
    } else if (entry.type === "message") {
      const msg = entry.message;
      if (msg.role === "user") start(base);
      if (msg.role !== "assistant") continue;
      for (const block of msg.content ?? []) {
        if (block.type === "toolCall" && block.name === "compress") calls.set(block.id, order);
      }
      const reported = usage(msg.usage);
      const status = msg.stopReason ?? "unknown";
      // A failed/cancelled stream can have SDK-initialized zeros instead of measured usage.
      const empty = ![reported.input, reported.output, reported.read, reported.write, reported.cost.total].some(n => n && n > 0);
      const measured = (status === "error" || status === "aborted") && empty ? usage(undefined) : reported;
      const startedAt = date(msg.timestamp);
      const r = {
        ...base,
        ...measured,
        provider: msg.provider,
        model: msg.model,
        status,
        startedAt,
        duration: elapsed(startedAt, base.at),
        miss: null,
      };
      (turn ?? start(base)).requests.push(r);
      requests.push(r);
      model ??= { provider: msg.provider, model: msg.model };
    }
  }

  const nudges = items.filter(item => item.kind === "nudge");
  const unavailable = acp?.status === "available" ? null : acp;
  let folded: { blocks: number; tokens: number; tier: number }[] | undefined;
  if (acp?.status === "available") {
    const runs = new Map<string, { item: Extract<Boundary, { kind: "fold" }>; minOrder: number }>();
    for (const block of acp.blocks) {
      const viaCall = block.callId ? calls.get(block.callId) : undefined;
      // Do not show folds from a different branch. Older blocks may lack a tool call id.
      const viaMessages = !block.callId && block.messageIds.length > 0 && block.messageIds.every(id => positions.has(id));
      const minOrder = viaCall ?? (viaMessages ? block.messageIds.reduce((max, id) => Math.max(max, positions.get(id) ?? -1), -1) : null);
      if (minOrder === null) continue;
      const run = runs.get(block.runId) ?? {
        item: {
          kind: "fold",
          id: `acp-${block.blockId}`,
          at: block.at,
          order: minOrder + 0.5,
          blocks: 0,
          tokens: 0,
          tiers: [],
          prompts: null,
        },
        minOrder,
      };
      run.item.at = Math.min(run.item.at ?? block.at, block.at);
      run.item.blocks++;
      run.item.tokens += block.tokens;
      if (!run.item.tiers.includes(block.tier)) run.item.tiers.push(block.tier);
      runs.set(block.runId, run);
    }
    for (const { item, minOrder } of runs.values()) {
      // Tool results are persisted later than the sidecar write. Place the fold before the first entry after that write.
      const after = entries.findIndex((entry, i) => i > minOrder && Date.parse(entry.timestamp) > item.at!);
      item.order = (after < 0 ? entries.length : after) - 0.5;
      items.push(item);
    }
    // Sidecar active metadata is session-wide; it can lag a branch switch until ACP runs again.
    folded = [1, 2, 3].map(tier => {
      const blocks = acp.blocks.filter(block => block.active && block.tier === tier);
      return { tier, blocks: blocks.length, tokens: blocks.reduce((sum, block) => sum + block.tokens, 0) };
    });
  }
  items.sort((a, b) => a.order - b.order);
  const boundaries = items.filter(item => item.kind !== "turn");
  let previous: Request | undefined;
  let adjacent: Request | undefined;
  let warm: Extract<Boundary, { kind: "warm" }> | undefined;
  let pendingCompact: Extract<Boundary, { kind: "compact" }> | undefined;
  const signals = new Set<Reason>();
  // Keep the price estimates on whole requests; timing signals cannot split a request's cost by cause.
  const cacheGroups = new Map<CacheSignal, (number | null)[]>();
  let nextBoundary = 0;
  for (const request of requests) {
    const between: Boundary[] = [];
    while (boundaries[nextBoundary] && boundaries[nextBoundary]!.order < request.order) {
      const boundary = boundaries[nextBoundary++]!;
      if (boundary.kind === "warm") warm = boundary;
      if (boundary.kind === "compact") pendingCompact = boundary;
      if (boundary.kind === "model" || boundary.kind === "compact" || boundary.kind === "fold") {
        if (boundary.kind !== "model" || boundary.previous) signals.add(boundary.kind);
        between.push(boundary);
      }
    }
    const fold = between[0];
    if (
      fold?.kind === "fold" &&
      between.length === 1 &&
      adjacent?.provider === request.provider &&
      adjacent.model === request.model &&
      adjacent.prompt !== null &&
      adjacent.prompt > 0 &&
      request.prompt !== null &&
      request.prompt > 0 &&
      fold.at !== null &&
      adjacent.at !== null &&
      adjacent.at <= fold.at &&
      request.startedAt !== null &&
      fold.at <= request.startedAt
    )
      fold.prompts = { before: adjacent.prompt, after: request.prompt };
    adjacent = request;
    if (pendingCompact && request.prompt !== null && request.prompt > 0) {
      pendingCompact.nextPrompt = request.prompt;
      pendingCompact = undefined;
    }
    let signal: CacheSignal = "unknown";
    if (request.prompt !== null && request.prompt > 0 && request.read !== null) {
      const reasons = new Set(signals);
      if (previous && (previous.provider !== request.provider || previous.model !== request.model)) reasons.add("model");
      const gap = elapsed(
        warm?.provider === request.provider && warm.model === request.model ? warm.at : (previous?.at ?? null),
        request.startedAt,
      );
      if (gap !== null && gap >= 5 * 60_000) reasons.add("gap");
      if (!reasons.size) reasons.add(previous || warm ? "unknown" : "first");
      signal = reasons.size === 1 ? [...reasons][0]! : "multiple";
      if ((request.prompt - request.read) / request.prompt >= 0.2) request.miss = { reasons: [...reasons], gap };
      previous = request;
      warm = undefined;
      signals.clear();
    }
    const costs = [request.cost.input, request.cost.write];
    if (costs.some(cost => cost !== 0)) {
      const group = cacheGroups.get(signal) ?? [];
      group.push(...costs);
      cacheGroups.set(signal, group);
    }
  }

  const turns = items.map(item =>
    item.kind === "turn"
      ? {
          ...item,
          totals: totals(item.requests),
          duration: elapsed(item.at, item.requests.at(-1)?.at ?? null),
        }
      : item,
  );
  const peak = turns.reduce<Extract<(typeof turns)[number], { kind: "turn" }> | undefined>(
    (best, item) =>
      item.kind === "turn" &&
      item.requests.length &&
      item.totals.cost.value !== null &&
      (!best || item.totals.cost.value > (best.totals.cost.value ?? -1))
        ? item
        : best,
    undefined,
  );
  return {
    total: items.length,
    items: turns.slice(-300),
    summary: {
      ...totals([...requests, ...otherUsage]),
      requests: requests.length,
      operations: otherUsage.length,
      cache: {
        cost: totalCounters(requests.flatMap(request => [request.cost.input, request.cost.write])),
        groups: [...cacheGroups].map(([signal, costs]) => ({ signal, requests: costs.length / 2, cost: totalCounters(costs) })),
      },
      peak: peak ? { id: peak.id, at: peak.at, cost: peak.totals.cost } : null,
    },
    acp: folded
      ? { status: "available" as const, folded, nudges: nudges.length, latest: nudges.at(-1) ?? null }
      : unavailable
        ? { ...unavailable, nudges: nudges.length }
        : nudges.length
          ? { status: "unavailable" as const, nudges: nudges.length }
          : null,
  };
}
