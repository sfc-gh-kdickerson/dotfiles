import { findFiles } from "./navigation.js";
import { choice, uiThemes } from "./appearance.js";
import { $, button, esc, icon, opt, tag, where } from "./dom.js";

const textBreaks = "br, hr, p, div, h1, h2, h3, h4, h5, h6, pre, blockquote, li, tr, th, td, summary";
// A passage is text from document content only, without comment controls, and with the
// same structural separators as the server uses to validate the anchor.
export function markdownPassage(elements, range) {
  let text = "";
  const points = [];
  function space() {
    if (text && !text.endsWith(" ")) {
      text += " ";
      if (!range) points.push(null);
    }
  }
  function read(node) {
    if (range && !range.intersectsNode(node)) return;
    if (node.nodeType === Node.TEXT_NODE) {
      const start = range?.startContainer === node ? range.startOffset : 0;
      const end = range?.endContainer === node ? range.endOffset : node.length;
      if (start >= end) return;
      for (const match of node.data.slice(start, end).matchAll(/\s+|\S+/g)) {
        if (/^\s/.test(match[0])) space();
        else {
          text += match[0];
          if (!range) for (let i = 0; i < match[0].length; i++) points.push([node, start + match.index + i]);
        }
      }
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const separates = node.matches(textBreaks);
    if (separates) space();
    for (const child of node.childNodes) read(child);
    if (separates) space();
  }
  for (const el of elements) {
    space();
    read(el);
  }
  return { text: text.trimEnd(), points };
}

// Drafts, selection, dialogs, and delivery to Pi. The page owns the shared state and the snapshot loader.
export function createAnnotator(view) {
  const state = view.state;
  let focusBefore;
  function quoteFor(anchor, snap = view.data()) {
    if (!snap) return undefined;
    if (anchor.kind === "file") return view.hasPath(anchor.path) ? "" : undefined;
    if (anchor.kind === "markdown" && snap.mode === "markdown" && anchor.path === snap.path) {
      return snap.source
        .split("\n")
        .slice(anchor.start - 1, anchor.end)
        .join("\n")
        .slice(0, 4000);
    }
    if (anchor.kind === "diff" && snap.mode === "code") {
      const rows = snap.files
        .find(f => f.path === anchor.path)
        ?.hunks.flatMap(h => h.rows.filter(r => r[anchor.side] >= anchor.start && r[anchor.side] <= anchor.end));
      if (rows?.length === anchor.end - anchor.start + 1 && rows.length <= 100)
        return rows
          .map(r => r.text)
          .join("\n")
          .slice(0, 4000);
    }
    return undefined;
  }
  async function persist(list, undoRemoval = false) {
    const current = state.current;
    const result = await view.api("drafts", {
      snapshot: current.data.id,
      version: current.version,
      drafts: list.map(({ stale, ...d }) => d),
      ...(undoRemoval ? { undoRemoval: true } : {}),
    });
    current.version = result.version;
    current.drafts = result.drafts ?? list;
    view.updateDocumentDrafts(result);
    if (result.undoToken) state.markdownUndo = { workspace: state.workspace.id, token: result.undoToken };
  }
  function modal(title, content) {
    const dialog = $("dialog");
    if (!dialog.open) focusBefore = document.activeElement;
    dialog.innerHTML = `<div class="dialog-head"><h2 id="dialog-title">${esc(title)}</h2>${button("close", "", "close", "icon-btn", 'aria-label="Close dialog"')}</div>${content}`;
    dialog.setAttribute("aria-labelledby", "dialog-title");
    if (!dialog.open) dialog.showModal();
    dialog.querySelector("textarea")?.focus();
  }
  $("dialog").addEventListener("close", () => {
    if (focusBefore?.isConnected) focusBefore.focus();
  });
  function showModal(title, content) {
    modal(title, content);
  }
  function openAppearance() {
    const setting = (key, label, choices) => {
      const configured = view.configuredTheme(key, choices);
      const selected = choice(choices, view.preferences[key]);
      return `<label for="${key}">${label}</label><select class="ref" id="${key}">${opt("", `Pi default (${choices[configured]})`, selected)}${Object.entries(
        choices,
      )
        .map(([value, text]) => opt(value, text, selected))
        .join("")}</select>`;
    };
    modal(
      "Appearance",
      `<div class="appearance-settings">${setting("theme", "Interface theme", uiThemes)}${setting("markdownTheme", "Markdown preview theme", view.markdownThemes)}<p>The Markdown theme only affects the document preview. Browser choices apply to this review URL.</p></div>`,
    );
    $("theme").focus();
  }
  function openFinder() {
    modal(
      view.codeMode() ? "Find changed file" : "Find Markdown document",
      `<input class="ref finder-input" id="finder" role="combobox" aria-label="Fuzzy find file" aria-autocomplete="list" aria-expanded="true" aria-controls="finder-results" autocomplete="off" maxlength="256" placeholder="Type part of a file name or path…"><div class="finder-results" id="finder-results" role="listbox" aria-label="Matching files"></div><div class="finder-footer"><span id="finder-status" role="status"></span><span><kbd>↑</kbd> <kbd>↓</kbd> to move · <kbd>Enter</kbd> to open</span></div>`,
    );
    const input = $("finder"),
      list = $("finder-results");
    let results = [],
      active = 0;
    function select(index, scroll = false) {
      list.children[active]?.setAttribute("aria-selected", "false");
      active = index;
      const option = list.children[active];
      if (!option) {
        input.removeAttribute("aria-activedescendant");
        return;
      }
      option.setAttribute("aria-selected", "true");
      input.setAttribute("aria-activedescendant", option.id);
      if (scroll) option.scrollIntoView({ block: "nearest" });
    }
    function refresh() {
      const matches = findFiles(view.filePaths(), input.value, view.currentPath());
      results = matches.slice(0, 100);
      list.innerHTML = results
        .map(
          (path, index) =>
            `<div class="finder-option" id="finder-option-${index}" role="option" aria-selected="false" data-index="${index}" title="${esc(path)}">${icon("doc")}${view.pathLabel(path, true)}</div>`,
        )
        .join("");
      $("finder-status").textContent = !matches.length
        ? "No matching files"
        : matches.length > results.length
          ? `${results.length} of ${matches.length} matches`
          : `${matches.length} ${matches.length === 1 ? "match" : "matches"}`;
      list.scrollTop = 0;
      select(0);
    }
    function choose(index) {
      if (state.pending || results[index] === undefined) return;
      focusBefore = null;
      $("dialog").close();
      view.openFile(results[index]);
    }
    input.addEventListener("input", refresh);
    input.addEventListener("keydown", event => {
      if (event.isComposing || !results.length) return;
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        select(Math.min(results.length - 1, Math.max(0, active + (event.key === "ArrowDown" ? 1 : -1))), true);
      } else if (event.key === "Enter") {
        event.preventDefault();
        choose(active);
      }
    });
    list.addEventListener("click", event => {
      const option = event.target.closest("[data-index]");
      if (option) choose(Number(option.dataset.index));
    });
    refresh();
    input.focus();
  }
  function canClose() {
    if (state.pending) return false;
    const field = $("body");
    return !field || field.value === field.defaultValue || window.confirm("Discard your unsaved text?");
  }
  $("dialog").addEventListener("cancel", e => {
    if (!canClose()) e.preventDefault();
  });
  $("dialog").addEventListener("keydown", e => {
    if (e.key !== "Enter" || !(e.metaKey || e.ctrlKey) || e.isComposing || !$("compose")) return;
    e.preventDefault();
    if (!state.pending) $("compose").requestSubmit();
  });
  function formContent(anchor, quote, label, action, initial = "", required = true) {
    return `<form id="compose">${anchor ? `<div class="composer-anchor"><strong>${esc(where(anchor))}</strong>${quote ? `<pre>${esc(quote)}</pre>` : ""}</div>` : ""}
    <label for="body">${esc(label)}</label><textarea id="body" maxlength="4000" ${required ? "required" : ""}>${esc(initial)}</textarea><p id="form-error" class="form-error" role="alert" hidden></p><div class="dialog-actions">${button("close", "Cancel", null, "ghost")}<button class="btn primary" type="submit">${esc(action)}</button></div></form>`;
  }
  function onForm(action) {
    $("compose").addEventListener("submit", async event => {
      event.preventDefault();
      if (state.pending) return;
      const field = $("body"),
        value = field.value.trim();
      if (!value && field.required) return;
      await writeAction(() => action(value));
    });
  }
  async function writeAction(action) {
    if (state.pending) return;
    state.pending = true;
    const submit = $("compose")?.querySelector("button[type=submit]");
    if (submit) submit.disabled = true;
    try {
      const focusThread = await action();
      state.pending = false;
      $("dialog").close();
      view.resetSelection();
      view.render({ preserve: true });
      if (focusThread) $(`thread-${focusThread}`)?.focus({ preventScroll: true });
    } catch (error) {
      const err = $("form-error");
      if (err) {
        err.hidden = false;
        err.textContent = error.message;
      } else view.toast(error.message);
    } finally {
      state.pending = false;
      if (submit?.isConnected) submit.disabled = false;
      view.renderRail();
    }
  }
  async function send(kind, note, anchor) {
    const markdown = view.data().mode === "markdown";
    if (kind === "review" && !markdown) await persist(view.drafts());
    const result = await view.api("send", {
      kind, note, anchor, version: state.current.version, snapshot: view.data().id,
      ...(markdown && kind === "review" ? { reviewVersion: state.reviewVersion } : {}),
    });
    const { message, version } = result;
    if (kind === "review") {
      state.current.drafts = result.drafts ?? [];
      state.current.version = version;
      view.updateDocumentDrafts(result);
    }
    state.messages = [...state.messages.filter(m => m.id !== message.id), message];
    view.toast(kind === "ask" ? "Question queued for Pi." : "Review queued for Pi.");
  }
  function composer(anchor, kind = "draft", original) {
    if (!anchor.path) return;
    if (kind !== "ask" && !view.codeMode() && state.reviewPending) {
      view.toast("Draft edits are paused while Pi handles this review.");
      return;
    }
    const quote = original?.quote ?? quoteFor(anchor);
    if (quote === undefined) {
      view.toast(view.codeMode() ? "Select adjacent lines on one side of the diff (up to 100)." : "Choose a block in the current document.");
      return;
    }
    if (state.reattach && !original && kind !== "ask") {
      confirmReattach(anchor, quote);
      return;
    }
    const ask = kind === "ask";
    modal(
      ask ? "Ask Pi" : original ? "Edit draft" : "Add review comment",
      formContent(
        anchor,
        anchor.selection || quote,
        ask ? "Question for Pi" : "Comment",
        ask ? "Send question" : original ? "Save draft" : "Add draft",
        original?.body,
      ),
    );
    onForm(async body => {
      if (ask) await send("ask", body, anchor);
      else {
        const draft = original ? { ...original, body } : { id: crypto.randomUUID(), snapshot: view.data().id, anchor, quote, body };
        await persist(original ? view.drafts().map(d => (d.id === original.id ? draft : d)) : [...view.drafts(), draft]);
        view.toast(original ? "Draft updated." : "Draft added.");
        return draft.id;
      }
    });
  }
  function submitReview() {
    const list = view.drafts();
    if (list.some(d => d.stale) || (!view.codeMode() && state.reviewPending)) return;
    const otherDocs = view.codeMode() ? [] : state.documentDrafts.filter(doc => doc.path !== view.data().path);
    const count = list.length + otherDocs.reduce((sum, doc) => sum + doc.count, 0);
    modal(
      "Submit review to Pi",
      `<p>${count ? `Send ${count} ${count === 1 ? "comment" : "comments"} in one message.` : "Send an overall review note."}</p>${count ? `<ul class="summary-list">${list.map(d => `<li>${esc(where(d.anchor))}</li>`).join("")}${otherDocs.map(doc => `<li>${esc(doc.path)} · ${doc.count} ${doc.count === 1 ? "draft" : "drafts"}</li>`).join("")}</ul>` : ""}${formContent(null, null, count ? "Overall note (optional)" : "Overall note", "Send to Pi", "", !count)}`,
    );
    onForm(note => send("review", note));
  }
  function confirmReattach(anchor, quote) {
    const old = state.reattach;
    if (anchor.path !== old.anchor.path) {
      view.toast("Select a replacement in the same file.");
      return;
    }
    modal(
      "Reattach draft",
      `<p>Confirm the replacement before attaching your draft to the new snapshot.</p><div class="composer-anchor"><strong>Original · ${esc(where(old.anchor))}</strong><pre>${esc(old.anchor.selection || old.quote)}</pre></div>${formContent(anchor, anchor.selection || quote, "Comment", "Reattach draft", old.body)}`,
    );
    onForm(async body => {
      await persist(view.drafts().map(d => (d.id === old.id ? { id: d.id, snapshot: view.data().id, anchor, quote, body } : d)));
      state.reattach = null;
      view.toast("Draft reattached.");
    });
  }
  function paintMessages() {
    if (!$("conversation")) return;
    $("conversation").innerHTML = [...state.messages]
      .reverse()
      .map(
        m =>
          `<section class="conversation-item"><div class="rail-head"><strong>${esc(m.target)}</strong>${tag(m.state, m.state === "answered" ? "sent" : "amber")}</div><p>${esc(m.title)}</p>${m.reply ? `<div class="agent-reply${m.replyHtml ? " rendered-reply" : ""}">${m.replyHtml || esc(m.reply)}</div>` : ""}</section>`,
      )
      .join("");
  }
  function selectLines(btn, shift, keyboard) {
    const side = btn.dataset.side,
      n = Number(btn.dataset.value);
    const card = btn.closest(".file-card");
    const origin =
      shift && state.selection?.anchor.side === side && state.selection.anchor.path === card.dataset.path ? state.selection.origin : n;
    const start = Math.min(n, origin),
      end = Math.max(n, origin);
    view.resetSelection();
    const anchor = { kind: "diff", path: card.dataset.path, side, start, end };
    state.file = anchor.path;
    if (quoteFor(anchor) === undefined) {
      view.toast("Select adjacent lines on one side of the diff (up to 100).");
      return;
    }
    card.querySelectorAll(`.ln[data-side="${side}"]`).forEach(el => {
      if (Number(el.dataset.value) < start || Number(el.dataset.value) > end) return;
      el.setAttribute("aria-pressed", "true");
      el.parentElement.classList.add("preview");
    });
    state.selection = { anchor, origin, element: btn };
    showSelection(btn.getBoundingClientRect(), true);
    if (keyboard) $("selection").querySelector("button")?.focus({ preventScroll: true });
  }
  function showSelection(rect, code) {
    $("selection").innerHTML =
      `<div class="selection-tools">${button("selection-comment", state.reattach ? "Reattach here" : "Comment", "plus")}${state.reattach ? "" : button("selection-ask", "Ask Pi", "comment", "ghost", view.pendingMessage() ? "disabled" : "")}</div>`;
    const tool = $("selection").firstElementChild,
      area = tool.getBoundingClientRect();
    const x = code ? rect.right + 7 : rect.left,
      y = code ? rect.bottom + 4 : rect.top - area.height - 5;
    tool.style.left = `${Math.max(8, Math.min(innerWidth - area.width - 8, x))}px`;
    tool.style.top = `${Math.max(6, Math.min(innerHeight - area.height - 6, y))}px`;
  }
  function collectSelection() {
    if (state.mode !== "markdown" || state.docMode !== "rendered" || !view.data() || $("dialog").open) return;
    view.resetSelection();
    const sel = getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount !== 1) return;
    const range = sel.getRangeAt(0).cloneRange();
    const article = $("main").querySelector(".document");
    if (!article?.contains(range.startContainer) || !article.contains(range.endContainer)) return;
    const chosen = [...article.querySelectorAll("[data-block]")].filter(
      el => range.intersectsNode(el) && markdownPassage(el.querySelectorAll(":scope > .block-content"), range).text,
    );
    if (!chosen.length) return;
    const element = chosen[0],
      start = Number(element.dataset.block),
      end = Number(chosen.at(-1).dataset.block);
    const status = $("selection-status");
    if (end - start >= 8) {
      if (status) status.textContent = "Select up to 8 blocks to comment · Updates paused";
      return;
    }
    const { text } = markdownPassage(
      chosen.flatMap(el => [...el.querySelectorAll(":scope > .block-content")]),
      range,
    );
    const { blocks, path } = view.data();
    const anchor = { kind: "markdown", path, start: blocks[start].start, end: blocks[end].end, selection: text.slice(0, 4000) };
    if (status) status.textContent = "Updates paused while selecting text";
    state.selection = { anchor, range, element };
    showSelection(range.getBoundingClientRect(), false);
  }
  $("selection").addEventListener("mousedown", e => e.preventDefault());
  $("selection").addEventListener("keydown", e => {
    if (e.key !== "Escape") return;
    const el = state.selection?.element;
    view.resetSelection();
    el?.focus({ preventScroll: true });
  });
  let selectionTimer;
  document.addEventListener("selectionchange", () => {
    clearTimeout(selectionTimer);
    selectionTimer = setTimeout(collectSelection, 100);
  });
  window.addEventListener(
    "scroll",
    () => {
      const selection = state.selection;
      if (selection?.element?.isConnected) {
        const rect = (selection.range ?? selection.element).getBoundingClientRect();
        if (rect.bottom > 0 && rect.top < innerHeight) {
          if (!$("selection").contains(document.activeElement)) showSelection(rect, !selection.range);
        } else $("selection").replaceChildren();
      } else $("selection").replaceChildren();
    },
    { passive: true },
  );
  document.addEventListener("keydown", e => {
    if (e.defaultPrevented || e.isComposing || $("dialog").open || state.pending) return;
    const chord = (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "k";
    const slash =
      e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.target.closest?.("input, textarea, select, [contenteditable]");
    if (chord || slash) {
      e.preventDefault();
      openFinder();
    }
  });
  return {
    quoteFor,
    canClose,
    openAppearance,
    openFinder,
    showModal,
    composer,
    submitReview,
    paintMessages,
    selectLines,
    writeAction,
    persist,
  };
}
