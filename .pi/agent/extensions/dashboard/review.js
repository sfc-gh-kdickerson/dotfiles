import { applyUiTheme, choice, defaultUiTheme, osTheme, preferenceKey, readPreferences, uiThemes, writePreference } from "./appearance.js";
import { createSessionFetch, pendingPollMs, pollMs, requestTimeoutMs } from "./session.js";
import { $, button, esc, icon } from "./dom.js";
import { createRenderer } from "./render.js";
import { createAnnotator } from "./annotate.js";
import { createSnapshot } from "./snapshot.js";
import { createSymbols } from "./symbols.js";

const capability = location.hash.slice(1);
const sessionFetch = createSessionFetch(capability, {
  epoch: document.querySelector("meta[name=pi-session]")?.content,
  timeoutMs: () => pacing().requestTimeoutMs,
});
$("context-link").hash = capability;
$("context-link").search = location.search;
$("code-link").hash = $("markdown-link").hash = $("visualizations-link").hash = capability;
// The query is `?<launch folder>[&ws=<worktree>][&md=<doc>]`, so a reload or a shared link reopens the same view.
const [dirPart = "", ...viewParts] = location.search.slice(1).split("&");
$("visualizations-link").search = location.search;
const dir = decodeURIComponent(dirPart);
const linkedView = new URLSearchParams(viewParts.join("&"));
if (dir) document.title = `${dir} · ${document.title}`;
const state = {
  workspaces: [],
  workspace: null,
  mode: "code",
  source: "unstaged",
  refs: { commit: "HEAD" },
  docs: [],
  changedDocuments: [],
  markdownUndo: null,
  path: null,
  current: null,
  file: null,
  visited: new Map(),
  folded: new Map(),
  changedSinceViewed: new Set(),
  diffMode: "",
  docMode: "rendered",
  messages: [],
  pending: false,
  loading: false,
  error: "",
  stale: "",
  updatedAt: 0,
  documentDrafts: [],
  reviewVersion: undefined,
  reviewPending: false,
  selection: null,
  reattach: null,
};
const markdownThemes = {
  inherit: "Match UI",
  cursor: "Cursor Light Modern",
  paper: "Paper",
  graphite: "Midnight",
  mocha: "Catppuccin Mocha",
};
const defaultThemes = { theme: defaultUiTheme, markdownTheme: "cursor" };
const textSizes = { small: "Small", normal: "Default", large: "Large", "extra-large": "Extra large" };
const preferences = { ...readPreferences() };
state.docMode = preferences.docMode === "source" ? "source" : "rendered";
let appearanceDefaults = {};
let toastTimer;
function savePreference(key, value) {
  if (value === "") delete preferences[key];
  else preferences[key] = value;
  writePreference(key, value);
}
const configured = (key, fallback) => (appearanceDefaults[key] === undefined ? fallback : appearanceDefaults[key]);
const configuredTheme = (key, choices) => choice(choices, appearanceDefaults[key]) || defaultThemes[key];
const uiTheme = () => choice(uiThemes, preferences.theme) || configuredTheme("theme", uiThemes);
const mdTheme = () => choice(markdownThemes, preferences.markdownTheme) || configuredTheme("markdownTheme", markdownThemes);
const wrapLines = () => (preferences.wrapLines === undefined ? configured("wrapLines", true) !== false : preferences.wrapLines !== false);
const textSize = () => choice(textSizes, preferences.textSize) || choice(textSizes, configured("textSize", "normal")) || "normal";
const diffMode = () =>
  choice({ unified: "Unified", split: "Split" }, preferences.diffMode) ||
  choice({ unified: "Unified", split: "Split" }, configured("diffMode", "unified")) ||
  "unified";
const pacing = () => ({
  pollMs: Number(configured("pollMs", pollMs)) || pollMs,
  requestTimeoutMs: Number(configured("requestTimeoutMs", requestTimeoutMs)) || requestTimeoutMs,
});
function applyAppearance() {
  applyUiTheme(uiTheme());
  const preview = $("markdown-preview");
  if (preview) preview.dataset.theme = mdTheme();
}
osTheme.addEventListener("change", applyAppearance);
window.addEventListener("storage", event => {
  if (event.key !== preferenceKey && event.key !== null) return;
  const theme = choice(uiThemes, readPreferences().theme);
  if (theme === choice(uiThemes, preferences.theme)) return;
  preferences.theme = theme;
  applyAppearance();
  if ($("theme")) $("theme").value = theme;
});
applyAppearance();

const filesResize = $("files-resize");
const minFileWidth = 150;
const currentFileWidth = () => $("files-panel").offsetWidth;
filesResize.setAttribute("aria-valuemin", String(minFileWidth));
function setFileWidth(width) {
  const layout = $("layout");
  const max = Math.max(minFileWidth, Math.min(600, Math.floor(window.innerWidth * 0.45)));
  if (Number.isFinite(width)) {
    width = Math.max(minFileWidth, Math.min(max, Math.round(width)));
    layout.style.setProperty("--file-width", `${width}px`);
  } else {
    layout.style.removeProperty("--file-width");
    width = parseInt(getComputedStyle(layout).getPropertyValue("--file-width"), 10);
  }
  filesResize.setAttribute("aria-valuemax", String(max));
  filesResize.setAttribute("aria-valuenow", String(width));
  return width;
}
setFileWidth(preferences.fileWidth);
window.addEventListener("resize", () => setFileWidth(preferences.fileWidth));
let fileDrag;
filesResize.addEventListener("pointerdown", event => {
  if (event.button !== 0 || fileDrag) return;
  event.preventDefault();
  filesResize.focus({ preventScroll: true });
  filesResize.setPointerCapture(event.pointerId);
  fileDrag = { id: event.pointerId, startX: event.clientX, width: currentFileWidth() };
});
filesResize.addEventListener("pointermove", event => {
  if (event.pointerId === fileDrag?.id) setFileWidth(fileDrag.width + event.clientX - fileDrag.startX);
});
filesResize.addEventListener("lostpointercapture", event => {
  if (event.pointerId !== fileDrag?.id) return;
  const width = currentFileWidth();
  if (width !== fileDrag.width) savePreference("fileWidth", width);
  fileDrag = undefined;
});
filesResize.addEventListener("keydown", event => {
  const step = event.key === "ArrowLeft" ? -16 : event.key === "ArrowRight" ? 16 : 0;
  if (!step) return;
  event.preventDefault();
  savePreference("fileWidth", setFileWidth(currentFileWidth() + step));
});

const data = () => state.current?.data;
const drafts = () => state.current?.drafts ?? [];
const activeFile = () => data()?.files?.find(f => f.path === state.file);
const sessionKey = document.querySelector("meta[name=pi-session]")?.content;
function fileState(key = state.current?.key) {
  if (!key) return { seen: new Map(), fold: new Set() };
  if (!state.visited.has(key)) {
    let saved;
    try { saved = JSON.parse(sessionStorage.getItem(`pi-review.files.${sessionKey}.${key}`)); } catch {}
    state.visited.set(key, new Map(saved?.viewed ?? []));
    state.folded.set(key, new Set(saved?.folded ?? []));
  }
  return { seen: state.visited.get(key), fold: state.folded.get(key) };
}
const viewed = () => fileState().seen;
const folded = () => fileState().fold;
function saveFileState(key = state.current?.key) {
  if (!key) return;
  try {
    sessionStorage.setItem(`pi-review.files.${sessionKey}.${key}`, JSON.stringify({ viewed: [...fileState(key).seen], folded: [...fileState(key).fold] }));
  } catch {}
}
function reconcileViewed(result) {
  const { seen, fold } = fileState(result.key);
  if (state.lastCodeKey !== result.key) state.changedSinceViewed = new Set();
  state.lastCodeKey = result.key;
  const files = new Map(result.data.files.map(file => [file.path, file.fingerprint]));
  for (const [path, fingerprint] of seen) {
    if (files.has(path) && files.get(path) === fingerprint) continue;
    seen.delete(path);
    fold.delete(path);
    if (files.has(path)) state.changedSinceViewed.add(path);
  }
  for (const path of fold) if (!files.has(path)) fold.delete(path);
  saveFileState();
}
function updateDocumentDrafts(info) {
  if (!info.documentDrafts) return;
  state.documentDrafts = info.documentDrafts;
  state.reviewVersion = info.reviewVersion;
  state.reviewPending = info.reviewPending === true;
}
const selectedPath = () => (data()?.mode === "markdown" ? data().path : activeFile()?.path);
const pendingMessage = () => state.messages.find(m => m.state === "queued" || m.state === "running");
const codeMode = () => state.mode === "code";
function connected(text, live) {
  if ($("connection").textContent !== text) $("connection").textContent = text;
  $("signal").dataset.connected = String(live);
}
// Requests that only read can be retried safely when a connection stalls.
const readOnly = new Set(["documents", "snapshot", "rescan", "document-drafts", "file-diff", "definitions", "file-text"]);
async function api(path, body, signal) {
  let response;
  try {
    response = await sessionFetch(path, {
      method: body === undefined ? "GET" : "POST",
      minTimeoutMs: path === "snapshot" && body?.target?.source === "pr" ? 60_000 : undefined,
      retry: (body === undefined || readOnly.has(path)) && body?.target?.source !== "pr" && !body?.removePath && !body?.undoToken,
      headers: body === undefined ? {} : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (signal?.aborted || !(error instanceof TypeError)) throw error;
    throw new Error("The Pi dashboard is unavailable. Run /dashboard in Pi and reopen its URL.");
  }
  const value = await response.json();
  if (!response.ok) throw Object.assign(new Error(value.error || "The review request failed."), { status: response.status });
  return value;
}
function toast(text) {
  clearTimeout(toastTimer);
  $("toast").textContent = text;
  toastTimer = setTimeout(() => {
    $("toast").textContent = "";
  }, 5200);
}
function resetSelection() {
  state.selection = null;
  $("selection").replaceChildren();
  if ($("selection-status")) $("selection-status").textContent = "";
  document.querySelectorAll(".preview").forEach(el => el.classList.remove("preview"));
  document.querySelectorAll(".ln[aria-pressed=true]").forEach(el => el.setAttribute("aria-pressed", "false"));
}
function hasPath(path) {
  return data()?.mode === "markdown" ? data().path === path : !!data()?.files?.some(f => f.path === path);
}
// Each worktree reopens in the mode (and document) it was last viewed in.
const savedViews = () => (preferences.views && typeof preferences.views === "object" ? preferences.views : {});
function recentDocuments() {
  const recent = savedViews()[state.workspace?.id]?.recentDocs;
  return Array.isArray(recent) ? recent.filter(path => typeof path === "string") : [];
}
const launchTitle = document.title;
function syncView({ push = false } = {}) {
  const w = state.workspace;
  if (!w) return;
  const markdown = state.mode === "markdown";
  const { [w.id]: previous, ...others } = savedViews();
  const path = (markdown ? state.path : null) ?? (typeof previous?.path === "string" ? previous.path : null);
  const recent = recentDocuments();
  const recentDocs = markdown && path ? [path, ...recent.filter(item => item !== path)].slice(0, 6) : recent;
  // Keep the 50 most recently viewed worktrees.
  savePreference(
    "views",
    Object.fromEntries([...Object.entries(others).slice(-49), [w.id, { mode: state.mode, path, source: state.source, recentDocs }]]),
  );
  const view = [
    w !== state.workspaces[0] && `ws=${encodeURIComponent(w.name)}`,
    markdown ? `md=${encodeURIComponent(state.path ?? "").replaceAll("%2F", "/")}` : `src=${state.source}`,
  ].filter(Boolean);
  const search = `?${[dirPart, ...view].join("&")}`;
  if (search !== location.search) history[push ? "pushState" : "replaceState"](history.state, "", `${search}${location.hash}`);
  document.title = markdown && state.path ? `${state.path} · ${launchTitle}` : launchTitle;
  $("context-link").search = search;
  $("visualizations-link").search = search;
  const named = view.filter(part => part.startsWith("ws="));
  $("code-link").search = `?${[dirPart, ...named, "view=code", `src=${state.source}`].join("&")}`;
  $("markdown-link").search = `?${[dirPart, ...named, `md=${encodeURIComponent(path ?? "").replaceAll("%2F", "/")}`].join("&")}`;
}

const view = {
  state,
  preferences,
  markdownThemes,
  textSizes,
  api,
  toast,
  data,
  drafts,
  activeFile,
  viewed,
  folded,
  saveFileState,
  reconcileViewed,
  updateDocumentDrafts,
  recentDocuments,
  selectedPath,
  pendingMessage,
  codeMode,
  hasPath,
  resetSelection,
  syncView,
  savePreference,
  configuredTheme,
  mdTheme,
  wrapLines,
  textSize,
  diffMode,
};
const page = createRenderer(view);
const notes = createAnnotator(view);
const snap = createSnapshot(view);
Object.assign(view, {
  render: page.render,
  renderToolbar: page.renderToolbar,
  renderSidebar: page.renderSidebar,
  renderMain: page.renderMain,
  renderRail: page.renderRail,
  filePaths: page.filePaths,
  fileCard: page.card,
  updateCard: page.updateCard,
  updateCurrentFile: page.updateCurrentFile,
  currentPath: page.currentPath,
  pathLabel: page.pathLabel,
  expandFileParents: page.expandFileParents,
  openFile: snap.openFile,
});
createSymbols(view, notes);

$("navigation-controls").innerHTML =
  `${button("toggle-files", "Files", "panel", "btn", 'aria-controls="files-panel"')}${button("find-file", "Find file", "search", "btn", 'title="Find file (Ctrl/⌘+K or /)" aria-keyshortcuts="Control+K Meta+K /"')}${button("toggle-rail", "Review", "rail", "btn", 'aria-controls="rail-panel"')}`;
$("appearance-control").innerHTML = button("appearance", "", "sun", "icon-btn", 'aria-label="Appearance" title="Appearance"');
$("files-edge").innerHTML = icon("panel");
$("rail-edge").innerHTML = icon("rail");
page.syncFilePanel();
page.syncRailPanel();

function setWorkspace(w, remembered = savedViews()[w.id]) {
  state.workspace = w;
  state.docs = [];
  state.changedDocuments = [];
  state.documentDrafts = [];
  state.reviewVersion = undefined;
  state.reviewPending = false;
  state.file = null;
  state.mode = !w.git || remembered?.mode === "markdown" ? "markdown" : "code";
  state.source = choice({ unstaged: true, commit: true, pr: true }, remembered?.source) || "unstaged";
  if (state.source === "pr" && w.detached) state.source = "unstaged";
  state.path = typeof remembered?.path === "string" ? remembered.path : null;
  page.renderToolbar();
  void snap.load({ documents: true });
}
// Code and Markdown are pages of the dashboard that switch in place; modified clicks still open a new tab.
for (const [id, mode] of [
  ["code-link", "code"],
  ["markdown-link", "markdown"],
])
  $(id).addEventListener("click", e => {
    if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (state.pending || state.mode === mode || !state.workspace) return;
    state.mode = mode;
    page.renderToolbar();
    void snap.load({ documents: true });
  });
document.addEventListener("change", e => {
  if (e.target.id === "wrap-lines") {
    savePreference("wrapLines", e.target.checked);
    document.querySelectorAll("#main .card[data-text-size]").forEach(card => card.toggleAttribute("data-no-wrap", !wrapLines()));
    return;
  }
  if (e.target.id === "text-size") {
    savePreference("textSize", choice(textSizes, e.target.value));
    document.querySelectorAll("#main .card[data-text-size]").forEach(card => (card.dataset.textSize = textSize()));
    return;
  }
  if (state.pending) return;
  if (e.target.id === "theme" || e.target.id === "markdownTheme") {
    savePreference(e.target.id, e.target.value);
    applyAppearance();
  } else if (e.target.id === "worktree") {
    setWorkspace(state.workspaces.find(w => w.id === e.target.value));
    $("worktree").focus();
  } else if (e.target.id === "source") {
    state.source = e.target.value;
    page.renderToolbar();
    void snap.load();
    ($("ref") ?? $("source")).focus();
  }
});
let lastComment;
function focusComment(thread) {
  if (!thread) return;
  lastComment = thread.id;
  thread.focus({ preventScroll: true });
  thread.scrollIntoView({ block: "center" });
}
document.addEventListener("click", async e => {
  const link = e.target.closest?.("a[data-md-path], a[data-md-fragment]");
  if (link && !e.defaultPrevented && !e.button && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey) {
    e.preventDefault();
    if (!state.pending) snap.openFile(link.dataset.mdPath || state.path, { fragment: link.dataset.mdFragment || "" });
    return;
  }
  const btn = e.target.closest("[data-act]");
  if (!btn || state.pending) return;
  const { act, value } = btn.dataset;
  if (act === "close") {
    if (notes.canClose()) $("dialog").close();
    return;
  }
  if (act === "appearance") {
    notes.openAppearance();
    return;
  }
  if (act === "toggle-files") {
    savePreference("filesHidden", !$("files-panel").hidden);
    page.syncFilePanel();
    return;
  }
  if (act === "toggle-rail") {
    savePreference("railHidden", !preferences.railHidden);
    page.syncRailPanel();
    return;
  }
  if (act === "find-file") {
    notes.openFinder();
    return;
  }
  if (act === "file-view") {
    savePreference("fileView", value);
    page.renderSidebar();
    return;
  }
  if (act === "folder") {
    e.preventDefault();
    const details = btn.parentElement;
    details.open = !details.open;
    page.folderStates.set(page.folderKey(value), details.open);
    const items = details.querySelector(":scope > .folder-items");
    if (details.open && items.hasAttribute("data-lazy")) page.fillFolder(value, Number(btn.dataset.depth), items);
    return;
  }
  if (act === "rescan") {
    try {
      state.workspaces = await api("rescan", {});
      setWorkspace(state.workspaces.find(w => w.id === state.workspace?.id) ?? state.workspaces[0]);
    } catch (error) {
      toast(error.message);
    }
    return;
  }
  if (act === "cancel-load") {
    snap.cancel();
    return;
  }
  if (act === "refresh") {
    void snap.load({ refresh: true });
    return;
  }
  if (act === "messages") {
    notes.showModal("Conversation in Pi", '<div id="conversation"></div>');
    notes.paintMessages();
    return;
  }
  if (act === "reveal-file") {
    if (!page.filePaths().includes(value)) return;
    if (preferences.fileView === "list") savePreference("fileView", "tree");
    if ($("files-panel").hidden) savePreference("filesHidden", false);
    if (codeMode()) state.file = value;
    page.expandFileParents(value);
    page.renderSidebar();
    page.syncFilePanel();
    const row = page.fileRow(value, true);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  if (act === "file") {
    snap.openFile(value);
    page.fileRow(value, btn.hasAttribute("data-tree-file"))?.focus({ preventScroll: true });
    return;
  }
  if (act === "document-drafts") {
    snap.openFile(value);
    return;
  }
  if (act === "discard-document-drafts") {
    if (!window.confirm(`Discard drafts for ${value}?`)) return;
    await notes.writeAction(async () => {
      const workspace = state.workspace.id;
      const result = await api("document-drafts", { workspace, removePath: value, reviewVersion: state.reviewVersion });
      view.updateDocumentDrafts(result);
      if (result.undoToken) {
        state.markdownUndo = { workspace, token: result.undoToken };
        offerMarkdownUndo("Drafts removed.");
      }
    });
    return;
  }
  if (act === "undo-markdown-delete") {
    const undo = state.markdownUndo;
    if (codeMode() || state.loading || state.reviewPending || !undo || undo.workspace !== state.workspace?.id) return;
    await notes.writeAction(async () => {
      const result = await api("document-drafts", { workspace: undo.workspace, undoToken: undo.token, reviewVersion: state.reviewVersion });
      state.markdownUndo = null;
      view.updateDocumentDrafts(result);
      toast("Drafts restored.");
    });
    await snap.sync();
    return;
  }
  if (!data() || state.loading) return;
  if (act === "diff-mode" || act === "doc-mode") {
    if (act === "diff-mode") savePreference("diffMode", value);
    else {
      state.docMode = value;
      savePreference("docMode", value);
    }
    resetSelection();
    page.renderMain({ preserve: true });
    $("main").querySelector(`[data-act="${act}"][aria-pressed=true]`)?.focus();
    return;
  }
  if (act === "viewed" || act === "toggle-file") {
    toggleFile(value, act);
    return;
  }
  if (act === "load-diff") {
    await loadDeferredDiff(value);
    return;
  }
  if (act === "fold-all" || act === "unfold-all") {
    const fold = folded();
    fold.clear();
    if (act === "fold-all") for (const path of page.filePaths()) fold.add(path);
    saveFileState();
    resetSelection();
    page.renderMain({ preserve: true });
    return;
  }
  if (act === "heading") {
    snap.openFile(state.path, { fragment: value });
    return;
  }
  if (act === "shortcuts") {
    notes.showModal("Code review shortcuts", '<p><kbd>J</kbd> / <kbd>K</kbd> Next / previous file · <kbd>V</kbd> Mark viewed · <kbd>X</kbd> Collapse / expand · <kbd>C</kbd> File comment · <kbd>/</kbd> Find file. Use arrow keys within the line numbers.</p>');
    return;
  }
  if (act === "line") {
    notes.selectLines(btn, e.shiftKey, e.detail === 0);
    return;
  }
  if (act === "selection-comment" || act === "selection-ask") {
    if (state.selection) notes.composer(state.selection.anchor, act.endsWith("ask") ? "ask" : "draft");
    return;
  }
  if (act === "block") {
    notes.composer({
      kind: "markdown",
      path: data().path,
      start: data().blocks[Number(value)].start,
      end: data().blocks[Number(value)].end,
      selection: "",
    });
    return;
  }
  if (act === "file-comment" || act === "ask") {
    notes.composer({ kind: "file", path: value || selectedPath() }, act === "ask" ? "ask" : "draft");
    return;
  }
  if (act === "submit") {
    notes.submitReview();
    return;
  }
  if (act === "cancel-reattach") {
    state.reattach = null;
    resetSelection();
    page.renderMain();
    return;
  }
  if (act === "comment-step") {
    const threads = [...$("main").querySelectorAll(".document-card .comment-card")];
    if (!threads.length) return;
    const current = threads.findIndex(thread => thread.id === lastComment);
    const next = value === "next" ? current + 1 : (current < 0 ? 0 : current) - 1;
    focusComment(threads[(next + threads.length) % threads.length]);
    return;
  }
  const draft = drafts().find(d => d.id === value);
  if (!draft) return;
  if (act === "edit") notes.composer(draft.anchor, "draft", draft);
  if (act === "delete") await notes.writeAction(async () => {
    const markdown = draft.anchor.kind === "markdown" || !codeMode();
    await notes.persist(drafts().filter(d => d !== draft), markdown);
    if (markdown) offerMarkdownUndo("Draft removed.");
  });
  if (act === "reattach") {
    resetSelection();
    if (codeMode()) snap.openFile(draft.anchor.path, { focus: false });
    state.reattach = draft;
    if (draft.anchor.kind === "file") {
      notes.composer({ kind: "file", path: draft.anchor.path });
      return;
    }
    page.renderMain({ preserve: true });
    const line = draft.anchor.start;
    const oldBlock = codeMode() ? -1 : data().blocks.findIndex(block => block.end >= line);
    const selector = draft.anchor.kind === "diff" ? `.ln[data-side="${draft.anchor.side}"][data-value="${line}"]`
      : state.docMode === "source" ? `[data-source-line="${line}"]` : `[data-block="${oldBlock}"] [data-act="block"]`;
    const root = codeMode() ? page.card(draft.anchor.path) : $("main");
    const target = root?.querySelector(selector) ?? $(`thread-${draft.id}`);
    target?.focus({ preventScroll: true });
    target?.scrollIntoView({ block: "center" });
  }
  if (act === "jump" && hasPath(draft.anchor.path)) {
    if (codeMode()) {
      snap.openFile(draft.anchor.path);
      if (!draft.stale && draft.anchor.kind === "diff" && !$(`thread-${draft.id}`)) await loadDeferredDiff(draft.anchor.path);
    }
    focusComment($(`thread-${draft.id}`));
  }
});
function offerMarkdownUndo(message) {
  toast(message + " ");
  $("toast").insertAdjacentHTML("beforeend", button("undo-markdown-delete", "Undo", null, "ghost"));
}
const loadingDiffs = new WeakMap();
async function loadDeferredDiff(path) {
  const current = state.current;
  const files = current?.data.files;
  const index = files?.findIndex(file => file.path === path);
  const file = files?.[index];
  if (!file?.deferred) return;
  if (loadingDiffs.has(file)) return loadingDiffs.get(file);
  const control = page.card(path)?.querySelector('[data-act="load-diff"]');
  if (control) {
    control.disabled = true;
    control.textContent = "Loading…";
  }
  const pending = (async () => {
    try {
      const full = await api("file-diff", { snapshot: current.data.id, path });
      if (state.current !== current || state.loading || full.fingerprint !== file.fingerprint) return;
      files[index] = full;
      const focus = control && document.activeElement === control;
      page.updateCard(path, focus ? { focus: "toggle-file" } : undefined);
    } catch (error) {
      if (state.current === current) toast(error.message);
    } finally {
      loadingDiffs.delete(file);
      if (control?.isConnected) {
        control.disabled = false;
        control.textContent = "Load diff";
      }
    }
  })();
  loadingDiffs.set(file, pending);
  return pending;
}
function toggleFile(path, act) {
  const file = data()?.files?.find(file => file.path === path);
  if (!file) return;
  const seen = viewed(), fold = folded();
  if (act === "viewed") {
    if (seen.delete(path)) fold.delete(path);
    else {
      seen.set(path, file.fingerprint ?? "");
      state.changedSinceViewed.delete(path);
      fold.add(path);
    }
    state.file = path;
    page.renderSidebar();
  } else if (!fold.delete(path)) fold.add(path);
  saveFileState();
  resetSelection();
  page.updateCard(path, { focus: act });
}
let scrolling = false;
window.addEventListener("scroll", () => {
  if (scrolling || !data()?.files?.length) return;
  scrolling = true;
  requestAnimationFrame(() => {
    scrolling = false;
    // Keep the selected file while the user is navigating the Files panel.
    if (document.activeElement?.matches('.file-row[aria-current="true"]')) return;
    const path = page.visibleFile();
    if (!codeMode() || !path || state.file === path) return;
    state.file = path;
    page.updateCurrentFile();
  });
}, { passive: true });
document.addEventListener("keydown", e => {
  if (e.defaultPrevented || e.isComposing || !codeMode() || !data()?.files?.length || state.loading || state.pending || $("dialog").open || e.altKey || e.ctrlKey || e.metaKey || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  const line = e.target.closest?.(".ln");
  if (line && ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) {
    const sameSide = [...line.closest(".diff").querySelectorAll(`.ln[data-side="${line.dataset.side}"]`)];
    const row = line.closest(".diff-row, .split-row");
    const index = sameSide.indexOf(line);
    const next = e.key === "ArrowUp" ? sameSide[index - 1] : e.key === "ArrowDown" ? sameSide[index + 1]
      : e.key === "Home" ? sameSide[0] : e.key === "End" ? sameSide.at(-1)
      : row?.querySelector(`.ln[data-side="${e.key === "ArrowLeft" ? "old" : "new"}"]`);
    if (!next) return;
    e.preventDefault();
    const old = line.closest(".diff").querySelector('.ln[tabindex="0"]');
    if (old) old.tabIndex = -1;
    next.tabIndex = 0;
    next.focus({ preventScroll: true });
    next.scrollIntoView({ block: "nearest", inline: "nearest" });
    return;
  }
  if (e.repeat || !["j", "k", "v", "x", "c", "?"].includes(e.key)) return;
  const paths = page.filePaths();
  const path = e.target.closest?.(".file-card")?.dataset.path ?? state.file ?? paths[0];
  e.preventDefault();
  if (e.key === "j" || e.key === "k") snap.openFile(paths[Math.min(paths.length - 1, Math.max(0, paths.indexOf(path) + (e.key === "j" ? 1 : -1)))]);
  if (e.key === "v" || e.key === "x") toggleFile(path, e.key === "v" ? "viewed" : "toggle-file");
  if (e.key === "c") notes.composer({ kind: "file", path });
  if (e.key === "?") $("main").querySelector('[data-act="shortcuts"]')?.click();
});
async function poll() {
  try {
    if (document.hidden) return;
    const messages = await api("messages");
    if (JSON.stringify(messages) !== JSON.stringify(state.messages)) {
      const finished = messages.some(
        m => (m.state === "answered" || m.state === "failed") && state.messages.find(o => o.id === m.id)?.state !== m.state,
      );
      state.messages = messages;
      if (finished) void snap.sync();
      page.renderRail();
      notes.paintMessages();
    }
    connected(pendingMessage() ? `Pi session · ${pendingMessage().state}` : "Pi session connected", true);
  } catch {
    connected("Pi session disconnected", false);
  } finally {
    setTimeout(poll, pendingMessage() ? Math.min(pendingPollMs, pacing().pollMs) : pacing().pollMs);
  }
}
// The worktree list and appearance defaults from this tab's last visit, so a reload or a return from
// Context starts loading the view without waiting for them; the fresh copies replace them when they arrive.
const bootKey = "pi-dashboard.boot";
function rememberedBoot() {
  try {
    const value = JSON.parse(sessionStorage.getItem(bootKey) ?? "null");
    return Array.isArray(value?.workspaces) && value.workspaces.length ? value : undefined;
  } catch {
    return undefined;
  }
}
function openLinkedView(link = linkedView) {
  // A view in the URL wins over the remembered one for its worktree.
  const named = link.get("ws"),
    linked = named === null ? state.workspaces[0] : state.workspaces.find(w => w.name === named);
  const fromUrl =
    linked &&
    (link.has("md")
      ? { mode: "markdown", path: link.get("md") || null }
      : named !== null || link.get("view") === "code" || link.has("src")
        ? { mode: "code", source: link.get("src") ?? savedViews()[linked.id]?.source }
        : undefined);
  if (linked && fromUrl) setWorkspace(linked, fromUrl);
  else setWorkspace(state.workspaces[0]);
}
window.addEventListener("popstate", () => {
  if (!state.workspaces.length) return;
  const [, ...parts] = location.search.slice(1).split("&");
  openLinkedView(new URLSearchParams(parts.join("&")));
});
let started = false;
async function start() {
  const remembered = started ? undefined : rememberedBoot();
  started = true;
  if (remembered) {
    state.workspaces = remembered.workspaces;
    appearanceDefaults = remembered.appearance ?? {};
    applyAppearance();
    openLinkedView();
  }
  try {
    const [workspaces, defaults] = await Promise.all([api("workspaces"), api("appearance")]);
    try {
      sessionStorage.setItem(bootKey, JSON.stringify({ workspaces, appearance: defaults }));
    } catch {}
    appearanceDefaults = defaults;
    applyAppearance();
    const current = remembered && workspaces.find(w => w.id === state.workspace?.id);
    state.workspaces = workspaces;
    if (current) {
      state.workspace = current;
      page.renderToolbar();
    } else openLinkedView();
    void poll();
  } catch (error) {
    connected("Not connected", false);
    $("main").innerHTML = `<div class="card empty-state" role="alert">${esc(error.message)}</div>`;
    setTimeout(start, 3000);
  }
}
const watch = () => {
  const wait = pacing().pollMs;
  setTimeout(() => {
    if (snap.followsWorktree()) void snap.sync();
    watch();
  }, wait);
};
watch();
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) void snap.sync();
});
void start();
