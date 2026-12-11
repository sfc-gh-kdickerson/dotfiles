import { questionInstructions, type Question } from "../questions.ts";
import type { Dashboard } from "./dashboard.ts";

type Json = Record<string, unknown>;
type Answer = { questionIndex: number; optionIndexes?: number[]; text?: string };

const CHOOSE_PREFIX = "pi.question.choose.";
const OPEN_ACTION = "pi.question.open";
const CANCEL_ACTION = "pi.question.cancel";
const SUBMIT_CALLBACK = "pi.question.submit";
const ACTIONS_BLOCK = "pi.question.actions";

// Slack limits (Block Kit reference).
const SECTION_TEXT = 3000;
const PLAIN_TEXT_INPUT = 3000;
const OPTION_TEXT = 75;
const OPTION_DESCRIPTION = 75;
const SELECT_OPTIONS = 100;
const MESSAGE_BLOCKS = 50;
const MODAL_BLOCKS = 100;
const BLOCKS_PER_MODAL_QUESTION = 3;
const HEADER_TEXT = 150;
const BUTTON_TEXT = 75;
const FALLBACK_TEXT = 3500;
const MAX_DIRECT_OPTIONS = 4;
const MAX_ID = 1000;
const HOME_BLOCKS = 100;
const BUTTON_URL = 3000;

const PREVIEW_NOTE = "Option previews are available in the terminal.";
const PREVIEW_SUFFIX = " (preview in terminal)";

/** Cut to `max` characters (never inside a surrogate pair), ending with an ellipsis when cut. */
const clip = (value: string, max: number): string => {
  const chars = Array.from(value);
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`;
};

// eslint-disable-next-line no-control-regex
const clean = (value: string): string => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");

/** Slack rejects empty text; keep user-supplied strings non-empty. */
const nonEmpty = (value: string, fallback: string): string => (value.trim() ? value : fallback);

/** Escape the three characters Slack mrkdwn treats as control syntax, so user text can't mention or link. */
const escapeMrkdwn = (value: string): string => clean(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const plain = (text: string, max: number): Json => ({ type: "plain_text", text: clip(nonEmpty(clean(text), "…"), max), emoji: false });
const mrkdwn = (text: string): Json => ({ type: "mrkdwn", text: clip(text, SECTION_TEXT) });

const requireId = (id: string): string => {
  if (!id || id.length > MAX_ID) throw new RangeError(`question id must be 1-${MAX_ID} characters`);
  return id;
};

const hasPreview = (questions: readonly Question[]): boolean => questions.some(q => q.options.some(o => o.hasPreview));

/** The modal holds a section, a select and a text input per question; selects hold at most 100 options. */
const modalFits = (questions: readonly Question[]): boolean =>
  questions.length * BLOCKS_PER_MODAL_QUESTION + (hasPreview(questions) ? 1 : 0) <= MODAL_BLOCKS &&
  questions.every(q => q.options.length <= SELECT_OPTIONS);

/** Plain or mrkdwn rendering of the numbered question list, one entry per question. */
const describe = (questions: readonly Question[], rich: boolean): string[] => {
  const text = (value: string, max: number) => escapeMrkdwn(clip(clean(value), max));
  const bold = (value: string) => (rich ? `*${value}*` : value);
  return questions.map((q, index) => {
    const heading = questions.length > 1 ? `${bold(`${index + 1}. ${text(q.header, 150)}`)}\n` : "";
    const options = q.options
      .map((o, i) => `${i + 1}. ${text(o.label, 200)} — ${text(o.description, 300)}${o.hasPreview ? PREVIEW_SUFFIX : ""}`)
      .join("\n");
    return `${heading}${text(q.question, 1500)}${q.multiSelect ? " (pick any)" : ""}\n${options}`;
  });
};

/** Pack entries into sections of at most 3000 characters. */
const chunk = (entries: readonly string[]): string[] => {
  const out: string[] = [];
  let current = "";
  const push = (piece: string) => {
    const joined = current ? `${current}\n\n${piece}` : piece;
    if (Array.from(joined).length <= SECTION_TEXT) current = joined;
    else {
      if (current) out.push(current);
      current = clip(piece, SECTION_TEXT);
    }
  };
  entries.forEach(push);
  if (current) out.push(current);
  return out;
};

const button = (actionId: string, text: string, value: string, extra: Json = {}): Json => ({
  type: "button",
  action_id: actionId,
  text: plain(text, BUTTON_TEXT),
  value,
  accessibility_label: clip(nonEmpty(clean(text), "Button"), BUTTON_TEXT),
  ...extra,
});

/**
 * Slack message for an open question. `label` is the public question label (e.g. `Q1`); when given, the
 * typed-reply instructions use it. Single-select questions with few options get one button per option.
 */
export function questionMessage(id: string, questions: readonly Question[], label?: string): { text: string; blocks: object[] } {
  requireId(id);
  const title = label ? `Question ${label}` : "Pi has a question";
  const typed = label ? questionInstructions(label, questions) : "You can also answer by replying in this thread.";
  const typedPlain = typed.replace(/`/g, "");
  const previews = hasPreview(questions);

  const only = questions.length === 1 ? questions[0] : undefined;
  const direct = only && !only.multiSelect && only.options.length <= MAX_DIRECT_OPTIONS ? only : undefined;
  const fits = modalFits(questions);
  const buttons: Json[] = [
    ...(direct?.options ?? []).map((o, i) =>
      button(`${CHOOSE_PREFIX}${i}`, `${i + 1}. ${clean(o.label)}`, id, {
        accessibility_label: clip(nonEmpty(clean(`Option ${i + 1}: ${o.label}`), `Option ${i + 1}`), BUTTON_TEXT),
      }),
    ),
    ...(fits ? [button(OPEN_ACTION, direct ? "Other…" : "Answer…", id, { style: "primary" })] : []),
    button(CANCEL_ACTION, "Decline", id, { style: "danger" }),
  ];

  const blocks: Json[] = [
    { type: "section", text: mrkdwn(`*${escapeMrkdwn(title)}*`) },
    ...chunk(describe(questions, true)).map(text => ({ type: "section", text: mrkdwn(text) })),
    ...(previews ? [{ type: "context", elements: [mrkdwn(PREVIEW_NOTE)] }] : []),
    { type: "context", elements: [mrkdwn(typed)] },
    { type: "actions", block_id: ACTIONS_BLOCK, elements: buttons },
  ];
  // Keep the actions block last and within Slack's 50-block cap.
  const kept = blocks.length > MESSAGE_BLOCKS ? [...blocks.slice(0, MESSAGE_BLOCKS - 1), blocks[blocks.length - 1]!] : blocks;

  const text = [title, ...describe(questions, false), ...(previews ? [PREVIEW_NOTE] : []), typedPlain].join("\n\n");
  return { text: clip(text, FALLBACK_TEXT), blocks: kept };
}

/** Closed question card retaining the prompt and options without interactive controls or reply instructions. */
export function closedQuestionMessage(questions: readonly Question[], label: string, outcome: string): { text: string; blocks: object[] } {
  const title = `Question ${clip(clean(label), HEADER_TEXT)}`;
  const outcomeText = clip(nonEmpty(clean(outcome), "…"), SECTION_TEXT);
  const previews = hasPreview(questions);
  const outcomeBlock: Json = { type: "context", elements: [plain(outcomeText, SECTION_TEXT)] };
  const blocks: Json[] = [
    { type: "section", text: mrkdwn(`*${escapeMrkdwn(title)}*`) },
    ...chunk(describe(questions, true)).map(text => ({ type: "section", text: mrkdwn(text) })),
    ...(previews ? [{ type: "context", elements: [mrkdwn(PREVIEW_NOTE)] }] : []),
    outcomeBlock,
  ];
  const kept = blocks.length > MESSAGE_BLOCKS ? [...blocks.slice(0, MESSAGE_BLOCKS - 1), outcomeBlock] : blocks;
  const fallbackOutcome = escapeMrkdwn(clip(outcomeText, Math.floor(FALLBACK_TEXT / 10)));
  const suffix = [...(previews ? [PREVIEW_NOTE] : []), fallbackOutcome].join("\n\n");
  const prefix = [escapeMrkdwn(title), ...describe(questions, false)].join("\n\n");
  const availablePrefix = FALLBACK_TEXT - Array.from(suffix).length - 2;
  const text = `${clip(prefix, availablePrefix)}\n\n${suffix}`;
  return { text, blocks: kept };
}

const choiceBlock = (index: number) => `pi.q.${index}.choice`;
const textBlock = (index: number) => `pi.q.${index}.text`;
const CHOICE_ACTION = "choice";
const TEXT_ACTION = "text";

const optionObject = (o: Question["options"][number], index: number): Json => {
  const suffix = o.hasPreview ? PREVIEW_SUFFIX : "";
  return {
    text: plain(`${index + 1}. ${o.label}`, OPTION_TEXT),
    value: String(index),
    description: plain(`${clip(clean(o.description), OPTION_DESCRIPTION - suffix.length)}${suffix}`, OPTION_DESCRIPTION),
  };
};

/**
 * Modal with, per question, a prompt, an optional select (single or multi) and an optional text field.
 * Exactly one of the two must be answered; `readQuestionModal` enforces that. `private_metadata` is the id.
 */
export function questionModal(id: string, questions: readonly Question[]): Record<string, unknown> {
  requireId(id);
  if (!modalFits(questions)) throw new RangeError("question does not fit in a Slack modal");
  const fields = questions.flatMap((q, index): Json[] => {
    const n = questions.length > 1 ? `${index + 1}. ` : "";
    const select: Json = {
      type: q.multiSelect ? "multi_static_select" : "static_select",
      action_id: CHOICE_ACTION,
      placeholder: plain(q.multiSelect ? "Choose one or more" : "Choose an option", HEADER_TEXT),
      options: q.options.map(optionObject),
    };
    return [
      {
        type: "section",
        text: mrkdwn(`${n ? `*${escapeMrkdwn(`${n}${clip(q.header, HEADER_TEXT)}`)}*\n` : ""}${escapeMrkdwn(q.question)}`),
      },
      {
        type: "input",
        block_id: choiceBlock(index),
        optional: true,
        label: plain(`${n}Choose from the options`, HEADER_TEXT),
        element: select,
      },
      {
        type: "input",
        block_id: textBlock(index),
        optional: true,
        label: plain(`${n}Or write your own answer`, HEADER_TEXT),
        hint: plain("Use either the options or your own answer, not both.", HEADER_TEXT),
        element: {
          type: "plain_text_input",
          action_id: TEXT_ACTION,
          multiline: true,
          max_length: PLAIN_TEXT_INPUT,
        },
      },
    ];
  });
  return {
    type: "modal",
    callback_id: SUBMIT_CALLBACK,
    private_metadata: requireId(id),
    notify_on_close: false,
    title: plain("Answer Pi", 24),
    submit: plain("Send answer", 24),
    close: plain("Close", 24),
    blocks: [...(hasPreview(questions) ? [{ type: "context", elements: [mrkdwn(PREVIEW_NOTE)] }] : []), ...fields],
  };
}

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Json) : undefined;

const field = (state: unknown, block: string, action: string): Json | undefined => record(record(record(state)?.[block])?.[action]);

/** Selected option indexes; `undefined` means the value is malformed. */
const readSelection = (value: Json | undefined, question: Question): number[] | undefined => {
  if (!value) return [];
  const picked = question.multiSelect ? value.selected_options : value.selected_option ? [value.selected_option] : [];
  if (picked != null && !Array.isArray(picked)) return undefined;
  const indexes = new Set<number>();
  for (const entry of picked ?? []) {
    const raw = record(entry)?.value;
    if (typeof raw !== "string" || !/^\d{1,3}$/.test(raw)) return undefined;
    const index = Number(raw);
    if (index >= question.options.length) return undefined;
    indexes.add(index);
  }
  return [...indexes].sort((a, b) => a - b);
};

/** Validate Slack `view.state.values`; each question needs exactly one of a selection or custom text. */
export function readQuestionModal(
  state: unknown,
  questions: readonly Question[],
): { answers: { questionIndex: number; optionIndexes?: number[]; text?: string }[] } | { errors: Record<string, string> } {
  const answers: Answer[] = [];
  const errors: Record<string, string> = {};
  questions.forEach((question, questionIndex) => {
    const selected = readSelection(field(state, choiceBlock(questionIndex), CHOICE_ACTION), question);
    const rawText = field(state, textBlock(questionIndex), TEXT_ACTION)?.value;
    const text = typeof rawText === "string" ? rawText.trim() : "";
    if (selected === undefined) errors[choiceBlock(questionIndex)] = "That choice is not available. Pick again.";
    else if (typeof rawText === "string" && Array.from(rawText).length > PLAIN_TEXT_INPUT)
      errors[textBlock(questionIndex)] = `Keep your answer under ${PLAIN_TEXT_INPUT} characters.`;
    else if (selected.length && text) errors[textBlock(questionIndex)] = "Choose an option or write your own answer, not both.";
    else if (selected.length) answers.push({ questionIndex, optionIndexes: selected });
    else if (text) answers.push({ questionIndex, text });
    else errors[choiceBlock(questionIndex)] = "Choose an option or write your own answer.";
  });
  return Object.keys(errors).length ? { errors } : { answers };
}

const isLink = (url: string) => /^https:\/\/[^\s<>|]+$/.test(url);

export const linkTitle = (title: string, permalink: string): string => {
  const label = escapeMrkdwn(clip(nonEmpty(clean(title), "Untitled session"), HEADER_TEXT)).replace(/\|/g, "¦");
  return isLink(permalink) ? `<${permalink}|${label}>` : label;
};

const statusLabel = (status: string, context?: string): string => {
  const label = escapeMrkdwn(clip(status, 100));
  const attention = /^(Reconnecting|Waiting for your answer|Waiting at the terminal)\b/i.test(status);
  return `${attention ? `*${label}*` : label}${context ? ` · ${escapeMrkdwn(context)}` : ""}`;
};
const section = (text: string): Json => ({ type: "section", text: mrkdwn(text) });
const contextLine = (text: string): Json => ({ type: "context", elements: [mrkdwn(text)] });
const isDisconnected = (status: string) => status.toLowerCase() === "disconnected";

const subagentState = { starting: "starting", running: "running", waiting: "needs a reply" };
const processState = {
  running: "running",
  terminating: "stopping",
  terminate_timeout: "didn’t stop",
  exited: "finished",
  failed: "failed",
  killed: "stopped",
};
const reviewLabel = {
  APPROVED: "approved",
  APPROVED_BLOCKED: "approved, merge blocked",
  CHANGES_REQUESTED: "changes requested",
  REVIEW_REQUIRED: "review required",
};
const taskState = { pending: "to do", in_progress: "in progress", completed: "done" };

type Group = readonly [heading: string, lines: readonly string[]];

/** Keep whole lines (especially PR links) under Slack's section text limit. */
const groupedSection = (groups: readonly Group[]): Json | undefined => {
  let room = SECTION_TEXT;
  const lines: string[] = [];
  for (const [heading, rows] of groups) {
    const header = `*${heading}*`;
    if (room < header.length + 1 + (rows[0]?.length ?? 0)) continue;
    lines.push(header);
    room -= header.length + 1;
    for (const row of rows) {
      if (room < row.length + 1) break;
      lines.push(row);
      room -= row.length + 1;
    }
  }
  if (lines.length) return section(lines.join("\n"));
};

const item = (name: string, state: string) => `${escapeMrkdwn(clip(name, 64))} · ${state}`;

const dashboardBlocks = ({ processes, subagents, prs, plan }: Dashboard): Json[] => {
  const failures: string[] = [];
  const waiting: string[] = [];
  const groups: Group[] = [];
  const subagentLines: string[] = [];
  for (const { name, state } of subagents ?? []) {
    if (state === "waiting") waiting.push(`🟡 Subagent ${item(name, "*needs a reply*")}`);
    else subagentLines.push(`• ${item(name, subagentState[state])}`);
  }
  if (subagentLines.length) groups.push(["Subagents", subagentLines]);

  const processLines: string[] = [];
  for (const { name, state } of processes ?? []) {
    if (state === "failed" || state === "terminate_timeout") failures.push(`🔴 Process ${item(name, `*${processState[state]}*`)}`);
    else processLines.push(`• ${item(name, processState[state])}`);
  }
  if (processLines.length) groups.push(["Background processes", processLines]);

  const prLines: string[] = [];
  for (const { url, label, state, ci, review } of prs ?? []) {
    const row = [
      linkTitle(clip(label, 52), url),
      state?.toLowerCase(),
      ci && (ci === "failed" ? "*CI failed*" : `CI ${ci}`),
      review && reviewLabel[review],
    ].filter(Boolean).join(" · ");
    if (ci === "failed") failures.push(`🔴 ${row}`);
    else if (review === "CHANGES_REQUESTED" || review === "APPROVED_BLOCKED") waiting.push(`🟡 ${row}`);
    else prLines.push(`• ${row}`);
  }
  if (prLines.length) groups.push(["Tracked PRs", prLines]);

  const blocks: Json[] = [];
  if (failures.length || waiting.length) {
    const attention = groupedSection([["Needs attention", [...failures, ...waiting]]]);
    if (attention) blocks.push(attention);
  }
  if (plan && plan.length > 1) {
    const steps = plan.filter(({ state }) => state !== "completed");
    const active = steps.toSorted((a, b) => Number(b.state === "in_progress") - Number(a.state === "in_progress"));
    const rows = active.slice(0, 2).map(({ title, state }) => item(title, state === "in_progress" ? "*in progress*" : taskState[state]));
    const progress = `*Plan · ${plan.length - steps.length}/${plan.length} shown steps done*`;
    blocks.push(contextLine([progress, ...rows.map(row => `› ${row}`)].join("\n")));
  }
  const details = groupedSection(groups);
  if (details) blocks.push(details);
  return blocks;
};

type HomeSession = { title: string; permalink: string; status: string; context?: string; dashboard?: Dashboard };

const liveCard = ({ title, permalink, status, context, dashboard }: HomeSession): Json[] => {
  const name = nonEmpty(clean(title).replace(/\s+/g, " "), "Untitled session");
  const marker = status.toLowerCase() === "idle" ? "○" : "●";
  const model = dashboard?.model && escapeMrkdwn(clip(dashboard.model, 48));
  return [
    {
      type: "section",
      text: plain(`${marker}  ${name}`, HEADER_TEXT),
      ...(isLink(permalink) && permalink.length <= BUTTON_URL && {
        accessory: button("pi.home.open_thread", "Open thread ↗", "open", { url: permalink, accessibility_label: clip(`Open thread for ${name}`, BUTTON_TEXT) }),
      }),
    },
    contextLine([statusLabel(status), model, context && escapeMrkdwn(context)].filter(Boolean).join(" · ")),
    ...(dashboard ? dashboardBlocks(dashboard) : []),
  ];
};

/** Owner-only App Home: connected sessions with their live dashboard and links to past sessions. */
export function homeView(sessions: readonly HomeSession[]): Record<string, unknown> {
  const live = sessions.filter(s => !isDisconnected(s.status));
  const past = sessions.filter(s => isDisconnected(s.status));
  const blocks: Json[] = [{ type: "header", text: plain("Pi sessions", HEADER_TEXT) }];
  const divider = { type: "divider" };
  // Reserve space for the overflow line and only add whole cards.
  const limit = HOME_BLOCKS - 1;
  let shown = 0;
  if (live.length) {
    blocks.push(contextLine(`${live.length} live`));
    for (const session of live) {
      const card = liveCard(session);
      if (blocks.length + card.length + Number(shown > 0) > limit) break;
      if (shown) blocks.push(divider);
      blocks.push(...card);
      shown++;
    }
  } else {
    blocks.push(section("No connected sessions. Run `/track` in Pi, or send `!pair` in Messages and run `/track CODE` in Pi."));
  }
  if (past.length && blocks.length + 3 <= limit) {
    blocks.push(divider, contextLine(`*Disconnected · ${past.length}* · Run \`/track\` in the same Pi session to reconnect.`));
    const recent = past.slice(0, limit - blocks.length);
    blocks.push(...recent.map(s => section(linkTitle(s.title, s.permalink))));
    shown += recent.length;
  }
  const hidden = sessions.length - shown;
  if (hidden) blocks.push(contextLine(`+${hidden} more ${hidden === 1 ? "session" : "sessions"} not shown.`));
  return { type: "home", blocks };
}

/** Live root card for a Pi-created thread, with status/help actions. */
export function threadCard(title: string, status: string, context?: string): { text: string; blocks: object[] } {
  const name = clip(nonEmpty(clean(title), "Untitled session"), HEADER_TEXT);
  const state = nonEmpty(clean(status), "unknown");
  const instructions = isDisconnected(status)
    ? "Run `/track` in that Pi session to reconnect."
    : "Reply in this thread to talk to Pi. Disconnect with `/track off` in Pi.";
  return {
    text: clip(
      `Pi session: ${name} (${state}${context ? ` · ${clean(context)}` : ""}). ${instructions.replaceAll("`", "")}`,
      FALLBACK_TEXT,
    ),
    blocks: [
      section(`*${escapeMrkdwn(name)}* · ${statusLabel(state, context)}`),
      contextLine(instructions),
      ...(isDisconnected(status)
        ? []
        : [
            {
              type: "actions",
              block_id: "pi.thread.actions",
              elements: [button("pi.thread.status", "Status", "status"), button("pi.thread.help", "Help", "help")],
            },
          ]),
    ],
  };
}
