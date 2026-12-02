import { record } from "../questions.ts";

export const widgetLimit = 4;
export const planLimit = 12;
const nameLimit = 96;
const canonicalPrUrl = /^https:\/\/[A-Za-z0-9.-]+\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/([1-9][0-9]*)$/;
const processStates = ["running", "terminating", "terminate_timeout", "exited", "failed", "killed"] as const;
const subagentStates = ["starting", "running", "waiting"] as const;
const prStates = ["OPEN", "DRAFT", "MERGED", "CLOSED"] as const;
const ciStates = ["failed", "passed", "pending"] as const;
const reviews = ["APPROVED", "APPROVED_BLOCKED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"] as const;
const planStates = ["pending", "in_progress", "completed"] as const;

export type Dashboard = {
  model?: string;
  processes?: { name: string; state: (typeof processStates)[number] }[];
  subagents?: { name: string; state: (typeof subagentStates)[number] }[];
  prs?: {
    url: string;
    label: string;
    state?: (typeof prStates)[number];
    ci?: (typeof ciStates)[number];
    review?: (typeof reviews)[number];
  }[];
  plan?: { id: number; title: string; state: (typeof planStates)[number] }[];
};

// Export only bounded plain labels and known status values, never logs, commands or raw widget output.
const name = (value: unknown) =>
  typeof value === "string" ? Array.from(value.replace(/\p{C}/gu, " ").replace(/\s+/g, " ").trim()).slice(0, nameLimit).join("") : "";
const member = <T extends string>(options: readonly T[], value: unknown) => options.find(option => option === value);
const rows = <T>(array: unknown, limit: number, read: (row: Record<string, unknown>) => T | undefined): T[] | undefined => {
  if (!Array.isArray(array)) return;
  const kept: T[] = [];
  for (const raw of array) {
    const row = record(raw);
    const decoded = row && read(row);
    if (decoded) kept.push(decoded);
    if (kept.length === limit) break;
  }
  return kept.length ? kept : undefined;
};

/** Normalize both the local projection and the daemon's untrusted socket input. */
export function readDashboard(value: unknown): Dashboard | undefined {
  const data = record(value);
  if (!data) return;
  const processes = rows(data.processes, widgetLimit, row => {
    const label = name(row.name);
    const state = member(processStates, row.state);
    return label && state ? { name: label, state } : undefined;
  });
  const subagents = rows(data.subagents, widgetLimit, row => {
    const label = name(row.name);
    const state = member(subagentStates, row.state);
    return label && state ? { name: label, state } : undefined;
  });
  const prs = rows(data.prs, widgetLimit, row => {
    const { url } = row;
    if (typeof url !== "string" || url.length > 256) return;
    const match = canonicalPrUrl.exec(url);
    if (!match || match[0] !== url || !Number.isSafeInteger(Number(match[3]))) return;
    const [, owner, repo, number] = match;
    return {
      url,
      label: name(`${owner}/${repo}#${number}`),
      state: member(prStates, row.state),
      ci: member(ciStates, row.ci),
      review: member(reviews, row.review),
    };
  });
  const ids = new Set<number>();
  const plan = rows(data.plan, planLimit, row => {
    const title = name(row.title);
    const state = member(planStates, row.state);
    const { id } = row;
    if (!title || !state || typeof id !== "number" || !Number.isSafeInteger(id) || id < 1 || ids.has(id)) return;
    ids.add(id);
    return { id, title, state };
  });
  const model = name(data.model) || undefined;
  if (model || processes || subagents || prs || plan) return { model, processes, subagents, prs, plan };
}
