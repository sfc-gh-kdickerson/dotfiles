import { $, esc } from "./dom.js";

const identifierChar = /[\p{L}\p{M}\p{Nd}_$]/u;
const identifier = /^[\p{L}_$][\p{L}\p{M}\p{Nd}_$]{0,127}$/u;

/** The identifier at `offset` in `text` (or ending just before it), or null when there is none. */
export function identifierAt(text, offset) {
  const part = i => i >= 0 && i < text.length && identifierChar.test(text[i]);
  const at = part(offset) ? offset : part(offset - 1) ? offset - 1 : -1;
  if (at < 0) return null;
  let start = at,
    end = at + 1;
  while (part(start - 1)) start--;
  while (part(end)) end++;
  const name = text.slice(start, end);
  return identifier.test(name) ? { name, start, end } : null;
}

// Highlight.js tokens that are never symbols to look up.
const skippedTokens = [
  "hljs-comment",
  "hljs-string",
  "hljs-keyword",
  "hljs-built_in",
  "hljs-literal",
  "hljs-number",
  "hljs-regexp",
  "hljs-doctag",
];

const unavailable = reason => (/unavailable/i.test(reason) ? reason : `Lookup unavailable · ${reason}`);

// Hover an identifier in a code review to preview its definition; Cmd+click (macOS) or Ctrl+click opens it.
export function createSymbols(view, notes) {
  const mac = /Mac|iPhone|iPad/.test(navigator.userAgentData?.platform ?? navigator.platform ?? "");
  const modifier = mac ? "Meta" : "Control";
  const held = e => (mac ? e.metaKey : e.ctrlKey);
  const hint = `${mac ? "⌘" : "Ctrl"}+click to open`;
  const highlights = typeof Highlight === "function" && globalThis.CSS?.highlights;
  const cache = new Map();
  let hovered = null,
    linked = null,
    popover = null,
    note = null,
    picker = null,
    timer = 0,
    noteTimer = 0,
    frame = 0,
    pointer = null,
    hoverRequest = null,
    navigation = null;

  const enabled = () => view.codeMode() && view.data()?.mode === "code" && !!view.data().lookup && !view.state.loading;
  // Words behind an open dialog, or removed by a render, get no preview.
  const hidden = word => !word.code.isConnected || ($("dialog").open && !word.code.closest("dialog"));
  function wordAt(x, y) {
    let node, offset;
    if (document.caretPositionFromPoint) {
      const position = document.caretPositionFromPoint(x, y);
      node = position?.offsetNode;
      offset = position?.offset;
    } else if (document.caretRangeFromPoint) {
      const range = document.caretRangeFromPoint(x, y);
      node = range?.startContainer;
      offset = range?.startOffset;
    }
    if (node?.nodeType !== Node.TEXT_NODE) return null;
    const code = node.parentElement?.closest(".source");
    const path = code?.closest(".file-card, .file-view")?.dataset.path;
    if (!path) return null;
    // Interpolations inside strings (`${name}`) are code again.
    for (let el = node.parentElement; el && el !== code && !el.classList.contains("hljs-subst"); el = el.parentElement)
      if (skippedTokens.some(name => el.classList.contains(name))) return null;
    const hit = identifierAt(node.data, offset);
    if (!hit) return null;
    const range = document.createRange();
    range.setStart(node, hit.start);
    range.setEnd(node, hit.end);
    // The caret snaps to the nearest character, so confirm the pointer is over the word itself.
    const rect = [...range.getClientRects()].find(r => x >= r.left - 1 && x <= r.right + 1 && y >= r.top - 1 && y <= r.bottom + 1);
    return rect ? { name: hit.name, path, node, start: hit.start, range, rect, code } : null;
  }
  async function definitions(word, signal) {
    const snap = view.data();
    const key = JSON.stringify([snap.id, word.name, word.path]);
    if (cache.has(key)) return cache.get(key);
    const result = await view.api("definitions", { snapshot: snap.id, symbol: word.name, path: word.path }, signal);
    if (cache.size >= 200) cache.delete(cache.keys().next().value);
    cache.set(key, result);
    return result;
  }

  // Floating elements join the open dialog when the word is inside it, so they show above its top layer.
  const layer = word => word.code.closest("dialog") ?? document.body;
  function place(el, rect) {
    const box = el.getBoundingClientRect();
    const below = rect.bottom + 6 + box.height <= innerHeight - 8;
    el.style.left = `${Math.max(8, Math.min(innerWidth - box.width - 8, rect.left))}px`;
    el.style.top = `${below ? rect.bottom + 6 : Math.max(8, rect.top - box.height - 6)}px`;
  }
  function float(word, className, html) {
    const el = document.createElement("div");
    el.className = className;
    el.innerHTML = html;
    layer(word).append(el);
    place(el, word.rect);
    return el;
  }
  function hideNote() {
    clearTimeout(noteTimer);
    note?.remove();
    note = null;
  }
  function quiet(word, text) {
    hideNote();
    note = float(word, "symbol-note", esc(text));
    note.setAttribute("role", "status");
    noteTimer = setTimeout(hideNote, 2600);
  }
  function setLink(word) {
    if (linked === word) return;
    linked?.code.classList.remove("symbol-link");
    if (highlights) highlights.delete("pi-symbol");
    linked = word;
    if (!word) return;
    word.code.classList.add("symbol-link");
    if (highlights) highlights.set("pi-symbol", new Highlight(word.range));
  }
  function clearHover() {
    clearTimeout(timer);
    hoverRequest?.abort();
    hoverRequest = null;
    hovered = null;
    setLink(null);
    popover?.remove();
    popover = null;
  }
  function preview(result) {
    if (result.unavailable) return `<span class="symbol-quiet">${esc(unavailable(result.unavailable))}</span>`;
    const [first, ...rest] = result.definitions;
    if (!first) return "";
    const comment = first.comment
      ? `<div class="symbol-doc">${first.comment
          .slice(-4)
          .map(line => `<div>${esc(line)}</div>`)
          .join("")}</div>`
      : "";
    const more = rest.length ? `<span>+${rest.length}${result.truncated ? "+" : ""} more</span>` : "";
    return `${comment}<code class="symbol-sig">${esc(first.text.trim())}</code><div class="symbol-meta"><span class="symbol-loc">${esc(first.path)}:${first.line}</span>${more}<span class="symbol-hint">${hint}</span></div>`;
  }
  async function showPreview(word) {
    const controller = new AbortController();
    hoverRequest = controller;
    let html;
    try {
      html = preview(await definitions(word, controller.signal));
    } catch (error) {
      if (controller.signal.aborted) return;
      html = `<span class="symbol-quiet">${esc(unavailable(error.message))}</span>`;
    }
    if (hovered !== word || !html || picker || hidden(word)) return;
    popover = float(word, "symbol-pop", html);
    popover.setAttribute("role", "tooltip");
  }
  function track({ x, y, mod }) {
    const word = enabled() && !picker ? wordAt(x, y) : null;
    if (!word || hidden(word)) {
      if (hovered) clearHover();
      return;
    }
    if (hovered?.node !== word.node || hovered.start !== word.start) {
      clearHover();
      hovered = word;
      timer = setTimeout(() => void showPreview(word), 150);
    }
    setLink(mod ? hovered : null);
  }

  function flash(row) {
    row.classList.remove("symbol-target");
    void row.offsetWidth;
    row.classList.add("symbol-target");
    setTimeout(() => row.classList.remove("symbol-target"), 2000);
  }
  // A line shown in the review's diff scrolls into view there; anything else opens read-only at the revision.
  async function open(definition, word) {
    const snap = view.data();
    const file = definition.inReview ? snap?.files.find(f => f.path === definition.path) : undefined;
    if (file?.hunks.some(hunk => hunk.rows.some(row => row.new === definition.line))) {
      const dialog = $("dialog");
      if (dialog.open)
        await new Promise(resolve => {
          dialog.addEventListener("close", () => setTimeout(resolve), { once: true });
          dialog.close();
        });
      view.openFile(definition.path, { focus: false });
      const line = view.fileCard(definition.path)?.querySelector(`.ln[data-side="new"][data-value="${definition.line}"]`);
      if (line) {
        line.scrollIntoView({ block: "center" });
        line.focus({ preventScroll: true });
        flash(line.parentElement);
        return;
      }
    }
    await showFile(definition, word);
  }
  async function showFile(definition, word) {
    const snap = view.data();
    let file;
    try {
      file = await view.api("file-text", { snapshot: snap.id, path: definition.path, line: definition.line });
    } catch (error) {
      if (word.code.isConnected) quiet(word, `Couldn’t open ${definition.path} · ${error.message}`);
      return;
    }
    if (view.data() !== snap) return;
    const revision = file.revision === "working tree" ? "working tree" : `revision ${file.revision.slice(0, 12)}`;
    const shown = file.truncated ? ` · lines ${file.start}–${file.start + file.lines.length - 1} of ${file.total}` : "";
    const rows = file.lines
      .map((text, i) => {
        const n = file.start + i,
          target = n === file.line;
        return `<div class="file-view-row${target ? " file-view-target" : ""}" ${target ? 'aria-current="true"' : ""}><span class="file-view-ln" aria-hidden="true">${n}</span><code class="source">${file.html?.[i] ?? esc(text)}</code></div>`;
      })
      .join("");
    notes.showModal(
      `${file.path}:${file.line}`,
      `<p class="hint">Read-only · ${esc(revision)}${shown}</p><div class="file-view" data-path="${esc(file.path)}" data-text-size="${view.textSize()}" ${view.wrapLines() ? "" : "data-no-wrap"} role="region" tabindex="0" aria-label="${esc(file.path)} at ${esc(revision)}">${rows}</div>`,
    );
    clearHover();
    const dialog = $("dialog");
    dialog.querySelector(".file-view-target")?.scrollIntoView({ block: "center" });
    dialog.querySelector(".file-view")?.focus({ preventScroll: true });
  }

  function closePicker(restore) {
    if (!picker) return;
    const { el, returnFocus } = picker;
    picker = null;
    el.remove();
    if (restore && returnFocus?.isConnected) returnFocus.focus({ preventScroll: true });
  }
  function showPicker(word, result) {
    closePicker(false);
    const list = result.definitions;
    const returnFocus = document.activeElement;
    const label = `Definitions of ${word.name}`;
    const el = float(
      word,
      "symbol-picker",
      `<div class="symbol-picker-head"><span>${list.length}${result.truncated ? "+" : ""} definitions of <code>${esc(word.name)}</code></span><span><kbd>↑</kbd> <kbd>↓</kbd> <kbd>Enter</kbd> <kbd>Esc</kbd></span></div><div class="symbol-options" role="listbox" tabindex="0" aria-label="${esc(label)}">${list
        .map(
          (d, i) =>
            `<div class="symbol-option" role="option" id="symbol-option-${i}" data-index="${i}" aria-selected="false"><span class="symbol-loc">${esc(d.path)}:${d.line}${d.inReview ? '<span class="tag">In review</span>' : ""}</span><code>${esc(d.text.trim())}</code></div>`,
        )
        .join("")}</div>`,
    );
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-label", label);
    const listbox = el.querySelector("[role=listbox]");
    let active = 0;
    const select = index => {
      listbox.children[active]?.setAttribute("aria-selected", "false");
      active = index;
      const option = listbox.children[active];
      option.setAttribute("aria-selected", "true");
      listbox.setAttribute("aria-activedescendant", option.id);
      option.scrollIntoView({ block: "nearest" });
    };
    const choose = index => {
      closePicker(false);
      void open(list[index], word);
    };
    select(0);
    el.addEventListener("mousedown", e => e.preventDefault());
    el.addEventListener("click", e => {
      const option = e.target.closest("[data-index]");
      if (option) choose(Number(option.dataset.index));
    });
    listbox.addEventListener("keydown", e => {
      e.stopPropagation();
      const last = list.length - 1;
      const next = { ArrowDown: Math.min(last, active + 1), ArrowUp: Math.max(0, active - 1), Home: 0, End: last }[e.key];
      if (next !== undefined) {
        e.preventDefault();
        select(next);
      } else if (e.key === "Enter") {
        e.preventDefault();
        choose(active);
      } else if (e.key === "Escape") {
        e.preventDefault();
        closePicker(true);
      }
    });
    el.addEventListener("focusout", e => {
      if (!el.contains(e.relatedTarget)) closePicker(false);
    });
    picker = { el, returnFocus };
    listbox.focus({ preventScroll: true });
  }
  async function navigate(word) {
    navigation?.abort();
    const controller = (navigation = new AbortController());
    cancelAnimationFrame(frame);
    frame = 0;
    clearHover();
    hideNote();
    let result;
    try {
      result = await definitions(word, controller.signal);
    } catch (error) {
      if (!controller.signal.aborted) quiet(word, unavailable(error.message));
      return;
    }
    if (controller.signal.aborted) return;
    if (result.unavailable) quiet(word, unavailable(result.unavailable));
    else if (!result.definitions.length) quiet(word, `No definition found for ${word.name}`);
    else if (result.definitions.length === 1) await open(result.definitions[0], word);
    else showPicker(word, result);
  }

  document.addEventListener(
    "pointermove",
    e => {
      if (e.pointerType !== "mouse" || e.buttons) {
        if (hovered) clearHover();
        return;
      }
      pointer = { x: e.clientX, y: e.clientY, mod: held(e) };
      frame ||= requestAnimationFrame(() => {
        frame = 0;
        track(pointer);
      });
    },
    { passive: true },
  );
  document.documentElement.addEventListener("mouseleave", clearHover);
  window.addEventListener("blur", () => {
    clearHover();
    hideNote();
  });
  window.addEventListener(
    "scroll",
    e => {
      if (hovered) clearHover();
      hideNote();
      if (picker && !picker.el.contains(e.target)) closePicker(false);
    },
    { capture: true, passive: true },
  );
  document.addEventListener("keydown", e => {
    if (e.key === "Escape") {
      clearHover();
      hideNote();
    } else if (e.key === modifier && hovered) setLink(hovered);
  });
  document.addEventListener("keyup", e => {
    if (e.key === modifier) setLink(null);
  });
  // Only a modified click navigates; plain clicks and drag selection are left alone.
  document.addEventListener(
    "mousedown",
    e => {
      if (!e.button && held(e) && enabled() && wordAt(e.clientX, e.clientY)) e.preventDefault();
    },
    true,
  );
  document.addEventListener(
    "click",
    e => {
      if (e.button || !held(e) || !enabled()) return;
      const word = wordAt(e.clientX, e.clientY);
      if (!word) return;
      e.preventDefault();
      e.stopPropagation();
      void navigate(word);
    },
    true,
  );
}
