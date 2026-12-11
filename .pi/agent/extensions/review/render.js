import { markdownPassage } from "./annotate.js";
import { fileInfo, fileTree } from "./navigation.js";
import { $, button, esc, icon, opt, tabs, tag, where } from "./dom.js";

const checkStates = [
  ["failing", "✗", "failing", "Failing"],
  ["pending", "●", "pending", "Pending"],
  ["passing", "✓", "passing", "Passed"],
  ["skipped", "–", "skipped", "Skipped"],
];
const checkLabel = Object.fromEntries(
  checkStates.map(([state, mark, , label]) => [state, `<span aria-hidden="true">${mark}</span> ${label}`]),
);
const plainText = html => {
  const template = document.createElement("template");
  template.innerHTML = html;
  return template.content.textContent.replace(/\s+/g, " ").trim();
};
// Description and checks start folded to one line each so the first file stays in view; counts show without expanding.
function prContext(pr, isOpen) {
  const section = (name, title, summary, content) =>
    `<details class="pr-section" data-pr-section="${name}" ${isOpen(name) ? "open" : ""}><summary>${icon("chevron")}<span class="label pr-section-title">${title}</span>${summary}</summary>${content}</details>`;
  const row = (title, text) =>
    `<div class="pr-section pr-row"><span class="label pr-section-title">${title}</span><span class="hint">${esc(text)}</span></div>`;
  const description = pr.description
    ? section(
        "description",
        "Description",
        `<span class="pr-preview">${esc(plainText(pr.description).slice(0, 300))}</span>`,
        `<div class="pr-body rendered-reply">${pr.description}</div>`,
      )
    : "";
  const { checks, unavailable } = pr.checks;
  const counts = checkStates
    .map(([state, mark, word]) => [state, mark, word, checks.filter(check => check.state === state).length])
    .filter(([, , , count]) => count)
    .map(
      ([state, mark, word, count]) =>
        `<span class="ci-count" data-state="${state}"><span aria-hidden="true">${mark}</span> ${count} ${word}</span>`,
    )
    .join("");
  const list = checks
    .map(check => {
      const name = check.url
        ? `<a href="${esc(check.url)}" target="_blank" rel="noopener noreferrer">${esc(check.name)} ↗</a>`
        : `<span>${esc(check.name)}</span>`;
      return `<li data-state="${check.state}"><span class="check-state">${checkLabel[check.state]}</span><span class="check-name">${name}</span><span class="check-meta">${esc(check.source)}${check.note ? ` · ${esc(check.note)}` : ""}</span></li>`;
    })
    .join("");
  const ci = checks.length
    ? section(
        "checks",
        "Checks",
        `<span class="ci-summary">${counts}${unavailable ? '<span class="hint">· Some unavailable</span>' : ""}</span>`,
        `<ul class="check-list">${list}</ul>${unavailable ? `<p class="hint check-note">Some checks couldn’t be loaded: ${esc(unavailable)}</p>` : ""}`,
      )
    : row("Checks", unavailable ? `CI unavailable: ${unavailable}` : "No checks");
  return `<section class="card pr-context" aria-label="Pull request description and checks">${description}${ci}</section>`;
}

// Draws the toolbar, file panel, diff or document, and the review rail from the page's current state.
export function createRenderer(view) {
  const state = view.state;
  const folderStates = new Map();
  const prSections = new Set();
  const folderKey = path => JSON.stringify([state.workspace?.id, state.mode, path]);
  let fillFolder = () => {};
  let lastTree = { paths: null, tree: null };
  const treeFor = paths => (lastTree.paths === paths ? lastTree.tree : (lastTree = { paths, tree: fileTree(paths) }).tree);
  const changedPaths = new WeakMap();
  const filePaths = () => {
    const snap = view.data();
    if (!view.codeMode()) return state.docs;
    if (!snap?.files) return [];
    if (!changedPaths.has(snap)) {
      const flatten = node => [...node.folders.values()].flatMap(flatten).concat(node.files.map(file => file.path));
      changedPaths.set(snap, flatten(treeFor(snap.files.map(f => f.path))));
    }
    return changedPaths.get(snap);
  };
  const currentPath = () => (view.codeMode() ? state.file : state.path);
  function expandFileParents(path) {
    let folder = "";
    for (const part of fileInfo(path).dir.split("/").slice(0, -1)) {
      folder += `${part}/`;
      folderStates.set(folderKey(folder), true);
    }
  }
  const fileRow = (path, inTree) =>
    [...$("files").querySelectorAll(".file-row")].find(row => row.dataset.value === path && row.hasAttribute("data-tree-file") === inTree);
  const revealButton = path =>
    button("reveal-file", "Reveal in tree", "folder", "ghost", `data-value="${esc(path)}" aria-controls="files"`);
  function pathLabel(path, withDir) {
    const { dir, name } = fileInfo(path);
    return `<span class="file-label"><span>${esc(name)}</span>${withDir && dir ? `<small>${esc(dir)}</small>` : ""}</span>`;
  }
  function renderToolbar() {
    const w = state.workspace;
    $("target").innerHTML =
      `<label class="control">${icon("branch")}<select id="worktree" aria-label="Worktree">${state.workspaces.map(ws => opt(ws.id, ws.name + (ws.branch ? ` / ${ws.branch}` : " · folder"), w?.id)).join("")}</select></label>
    ${button("rescan", "", "refresh", "icon-btn", 'aria-label="Rescan worktrees" title="Rescan worktrees"')}
    ${
      state.mode === "code"
        ? `<label class="control">${icon("layers")}<select id="source" aria-label="Change source">${[
            ["unstaged", "Unstaged changes"],
            ["commit", "Commit"],
            ["pr", w?.detached ? "Open pull request (no branch checked out)" : "Open pull request"],
          ]
            .map(([id, label]) => id === "pr" && w?.detached ? `<option value="pr" disabled>${esc(label)}</option>` : opt(id, label, state.source))
            .join("")}</select></label>`
        : ""
    }
    ${state.mode === "code" && state.source === "commit" ? `<form id="ref-form" class="row"><input class="ref" aria-label="Commit ref" id="ref" maxlength="180" value="${esc(state.refs.commit)}" placeholder="HEAD"><button class="btn" type="submit">Load</button></form>` : ""}`;
    $("code-link").hidden = !!w && !w.git;
    for (const [link, mode] of [
      [$("code-link"), "code"],
      [$("markdown-link"), "markdown"],
    ]) {
      if (state.mode === mode) link.setAttribute("aria-current", "page");
      else link.removeAttribute("aria-current");
    }
  }
  function syncFilePanel() {
    const hidden = view.preferences.filesHidden ?? matchMedia("(max-width: 550px)").matches;
    $("layout").toggleAttribute("data-files-hidden", hidden);
    $("files-panel").hidden = hidden;
    const toggle = $("navigation-controls").querySelector("[data-act=toggle-files]");
    toggle.setAttribute("aria-expanded", String(!hidden));
    toggle.title = hidden ? "Show file panel" : "Hide file panel";
    $("files-edge").hidden = !hidden;
  }
  // The draft count stays on the toggle so collapsing the panel doesn't hide pending drafts.
  function syncRailPanel() {
    const hidden = view.preferences.railHidden === true,
      count = view.codeMode() ? view.drafts().length : state.documentDrafts.reduce((sum, doc) => sum + doc.count, 0);
    $("layout").toggleAttribute("data-rail-hidden", hidden);
    $("rail-panel").hidden = hidden;
    const toggle = $("navigation-controls").querySelector("[data-act=toggle-rail]");
    toggle.setAttribute("aria-expanded", String(!hidden));
    toggle.title = hidden ? "Show review panel" : "Hide review panel";
    $("rail-edge").hidden = !hidden;
    toggle.innerHTML = `${icon("rail")}Review${count ? ` ${tag(String(count), "amber")}` : ""}`;
  }
  function renderSidebar() {
    const w = state.workspace,
      paths = filePaths(),
      current = currentPath();
    const scroll = $("files")?.scrollTop ?? 0;
    const focus = $("sidebar").contains(document.activeElement) ? document.activeElement.dataset : undefined;
    const counts = new Map();
    const seen = view.viewed();
    const list = view.preferences.fileView === "list";
    if (view.codeMode()) view.drafts().forEach(d => counts.set(d.anchor.path, (counts.get(d.anchor.path) ?? 0) + 1));
    else state.documentDrafts.forEach(({ path, count }) => counts.set(path, count));
    const file = (path, withDir) =>
      `<button type="button" class="file-row" data-act="file" data-value="${esc(path)}"${withDir ? "" : " data-tree-file"} aria-current="${current === path}" title="${esc(path)}">${icon("doc")}${pathLabel(path, withDir)}${counts.has(path) ? `<span class="count" title="Draft comments">${counts.get(path)}</span>` : ""}${view.codeMode() && seen.has(path) ? `<span class="check" title="Viewed">${icon("check")}</span>` : ""}</button>`;
    // Collapsed folders render their contents when first opened, so large trees stay cheap to draw.
    const grouped = (node, depth) =>
      [...node.folders.values()]
        .map(folder => {
          const expanded = folderStates.get(folderKey(folder.path)) ?? (view.codeMode() || depth === 0 || current?.startsWith(folder.path));
          return `<details ${expanded ? "open" : ""}><summary data-act="folder" data-value="${esc(folder.path)}" data-depth="${depth}" title="${esc(folder.path)}">${icon("chevron")}${icon("folder")}<span>${esc(folder.name)}</span></summary><div class="folder-items" ${expanded ? "" : "data-lazy"}>${expanded ? grouped(folder, depth + 1) : ""}</div></details>`;
        })
        .join("") + node.files.map(({ path }) => file(path, false)).join("");
    const changed = view.codeMode() ? [] : state.changedDocuments;
    const changedSet = new Set(changed);
    const recent = view.codeMode() ? [] : view.recentDocuments().filter(path => paths.includes(path) && !changedSet.has(path));
    const groupedDocs = new Set([...changed, ...recent]);
    const tree = list ? undefined : treeFor(paths);
    fillFolder = (path, depth, items) => {
      let node = tree;
      for (const part of path.split("/").slice(0, -1)) node = node?.folders.get(part);
      if (node) items.innerHTML = grouped(node, depth + 1);
      items.removeAttribute("data-lazy");
    };
    const group = (title, rows) => rows ? `<section class="document-group" aria-label="${title}"><h3 class="label">${title}</h3>${rows}</section>` : "";
    const other = list
      ? paths.filter(path => !groupedDocs.has(path)).map(path => file(path, true)).join("")
      : grouped(tree, 0);
    const rows = groupedDocs.size
      ? group("Changed", changed.map(path => file(path, true)).join("")) +
        group("Recent", recent.map(path => file(path, true)).join("")) +
        group(list ? "Other documents" : "All documents", other)
      : other;
    $("sidebar").innerHTML =
      `<div class="file-panel-head"><div class="label-row">${button("toggle-files", "", "panel", "icon-btn", 'aria-label="Hide file panel" title="Hide file panel" aria-controls="files-panel" aria-expanded="true"')}<div class="label">${view.codeMode() ? "Changed files" : "Documents"} · ${paths.length}</div></div><div class="tabs" aria-label="File navigator view">${tabs(
        [
          ["tree", "Tree", null],
          ["list", "List", null],
        ],
        list ? "list" : "tree",
        "file-view",
      )}</div></div>
    <nav class="file-nav" id="files" aria-label="Files">${rows || '<span class="hint">No files to show</span>'}</nav>
    <div class="sidebar-note"><strong>${w?.git ? "Worktree" : "Folder"}</strong><br>${esc(w?.root)}${view.codeMode() && view.data() ? `<br>${seen.size} of ${paths.length} viewed` : ""}</div>`;
    $("files").scrollTop = scroll;
    if (focus?.act === "file") fileRow(focus.value, focus.treeFile !== undefined)?.focus({ preventScroll: true });
    else if (focus?.act)
      [...$("sidebar").querySelectorAll("[data-act]")]
        .find(el => el.dataset.act === focus.act && el.dataset.value === focus.value)
        ?.focus({ preventScroll: true });
  }
  function renderRail() {
    const focus = $("rail").contains(document.activeElement) ? document.activeElement.dataset : undefined;
    const otherDocs = view.codeMode() ? [] : state.documentDrafts.filter(doc => doc.path !== view.data()?.path);
    const count = view.drafts().length + otherDocs.reduce((sum, doc) => sum + doc.count, 0),
      stale = view.drafts().filter(d => d.stale).length;
    const message = state.messages.at(-1);
    const busy = !!view.pendingMessage();
    const disabled = !view.data() || busy || stale || state.loading || state.pending || (!view.codeMode() && state.reviewPending);
    const submit = button("submit", "Submit review", "arrow", "btn primary", disabled ? "disabled" : "");
    const quickSubmit = $("review-submit");
    quickSubmit.hidden = !view.data();
    const focusSubmit = quickSubmit.contains(document.activeElement);
    quickSubmit.innerHTML = submit;
    if (focusSubmit) quickSubmit.firstElementChild?.focus({ preventScroll: true });
    syncRailPanel();
    $("rail").innerHTML =
      `<div class="rail-head"><h2>Review to Pi</h2>${tag(`${count} ${count === 1 ? "draft" : "drafts"}`, count ? "amber" : "")}${button("toggle-rail", "", "rail", "icon-btn", 'aria-label="Hide review panel" title="Hide review panel" aria-controls="rail-panel" aria-expanded="true"')}</div>
    <p class="hint">${view.codeMode() ? "Drafts stay in this Pi session. Nothing is posted to GitHub." : "One review can include drafts from multiple documents in this worktree."}</p>
    ${state.reviewPending ? '<div class="snap-alert" role="status">Pi is working on this review. Draft edits are paused.</div>' : ""}
    ${!view.codeMode() && state.markdownUndo && state.markdownUndo.workspace === state.workspace?.id && !state.reviewPending
      ? `<div class="snap-alert">Drafts removed. ${button("undo-markdown-delete", "Undo", null, "ghost", state.pending || state.loading ? "disabled" : "")}</div>` : ""}
    ${stale ? `<div class="snap-alert">${stale} ${stale === 1 ? "draft needs" : "drafts need"} reattaching or removing before sending.</div>` : ""}
    <div class="thread-list">${
      view
        .drafts()
        .map(
          d => `<div class="thread-summary"><button type="button" class="thread-item" data-act="jump" data-value="${d.id}"><span class="thread-title"><strong>${esc(where(d.anchor))}</strong>${tag(d.stale ? "Stale" : "Draft", d.stale ? "stale" : "amber")}</span><span class="thread-body">${esc(d.body)}</span></button>
      ${d.stale && !view.hasPath(d.anchor.path) ? button("delete", "Remove draft", null, "ghost", `data-value="${d.id}"`) : ""}</div>`,
        )
        .join("") || '<p class="hint">Add a comment on a line, a passage, or a whole file.</p>'
    }${otherDocs.map(({ path, count }) => `<div class="thread-summary">${button("document-drafts", `${esc(path)} · ${count} ${count === 1 ? "draft" : "drafts"}`, "doc", "ghost", `data-value="${esc(path)}"`)}${state.docs.includes(path) || state.reviewPending ? "" : button("discard-document-drafts", "Discard drafts for unavailable document", null, "ghost", `data-value="${esc(path)}"`)}</div>`).join("")}</div>
    <div class="actions">${submit}${button("ask", "Ask Pi", "comment", "btn", !view.selectedPath() || busy || state.pending ? "disabled" : "")}<p class="hint">${busy ? "Pi is working on your last message." : "Sends to the Pi session that opened this review."}</p></div>
    ${message ? `<div class="preview-msg" aria-live="polite"><span class="label">${esc(message.kind === "ask" ? "Question" : "Review")} · ${esc(message.state)}</span><p>${esc(message.title)}</p>${button("messages", "View conversation", null, "ghost")}</div>` : ""}`;
    if (focus?.act) [...$("rail").querySelectorAll("[data-act]")].find(el => el.dataset.act === focus.act && el.dataset.value === focus.value)?.focus({ preventScroll: true });
  }
  function inline(list) {
    return list
      .map(
        d => `<div class="inline-thread"><div class="comment-card" id="thread-${d.id}" tabindex="-1">
    <div class="person"><span class="avatar">Y</span><strong>You</strong>${tag(d.stale ? "Stale" : "Draft", d.stale ? "stale" : "amber")}</div>
    ${d.anchor.selection || (d.stale && d.quote) ? `<blockquote>${esc(d.anchor.selection || d.quote)}</blockquote>` : ""}<p>${esc(d.body)}</p>
    <div class="comment-foot"><span>${esc(where(d.anchor))}</span><div class="row">${d.stale ? button("reattach", "Reattach", null, "ghost", `data-value="${d.id}"`) : ""}${button("edit", "Edit", null, "ghost", `data-value="${d.id}"`)}${button("delete", "Remove", null, "ghost", `data-value="${d.id}"`)}</div></div>
    </div></div>`,
      )
      .join("");
  }
  function gutter(side, line, tabbable = false) {
    return line === null
      ? "<span></span>"
      : button(
          "line",
          line,
          null,
          "ln",
          `data-side="${side}" data-value="${line}" tabindex="${tabbable ? 0 : -1}" aria-label="Select ${side} line ${line}" title="Select line · Shift-click for a range" aria-pressed="false"`,
        );
  }
  function align(rows) {
    const pairs = [];
    for (let i = 0; i < rows.length;) {
      if (rows[i].kind === "context") {
        pairs.push([rows[i], rows[i]]);
        i++;
        continue;
      }
      const before = [],
        after = [];
      while (i < rows.length && rows[i].kind !== "context") {
        const row = rows[i++];
        (row.kind === "del" ? before : after).push(row);
      }
      for (let j = 0; j < Math.max(before.length, after.length); j++) pairs.push([before[j], after[j]]);
    }
    return pairs;
  }
  function renderDiff(file, comments) {
    const anchored = comments.filter(d => !d.stale && d.anchor.kind === "diff");
    const highlighted = (row, side) =>
      anchored.some(({ anchor: a }) => a.side === side && row[side] !== null && row[side] >= a.start && row[side] <= a.end);
    const end = (row, side) => (row ? anchored.filter(({ anchor: a }) => a.side === side && row[side] === a.end) : []);
    const body = r =>
      `<span class="sign">${r.kind === "add" ? "+" : r.kind === "del" ? "−" : ""}</span><code class="source">${r.html ?? esc(r.text)}</code>`;
    let first = true;
    const line = (side, value) => {
      const html = gutter(side, value, first);
      if (value !== null) first = false;
      return html;
    };
    const half = (r, side) =>
      r
        ? `<div class="half ${r.kind} ${highlighted(r, side) ? "active" : ""}">${line(side, r[side])}${body(r)}</div>`
        : '<div class="half"></div>';
    const load = file.deferred ? button("load-diff", "Load diff", null, "btn", `data-value="${esc(file.path)}" aria-label="Load diff for ${esc(file.path)}"`) : "";
    return `<div class="diff"><div class="diff-content">${file.notice ? `<p class="empty-file hint">${esc(file.notice)} ${load}</p>` : ""}${file.hunks
      .map(
        h =>
          `<div class="hunk">${esc(h.header)}</div>` +
          (view.diffMode() === "split"
            ? align(h.rows)
                .map(
                  ([a, b]) =>
                    `<div class="split-row">${half(a, "old")}${half(b, "new")}</div>${inline([...end(a, "old"), ...end(b, "new")])}`,
                )
                .join("")
            : h.rows
                .map(
                  r =>
                    `<div class="diff-row ${r.kind} ${highlighted(r, "old") || highlighted(r, "new") ? "active" : ""}">${line("old", r.old)}${line("new", r.new)}${body(r)}</div>${inline([...end(r, "old"), ...end(r, "new")])}`,
                )
                .join("")),
      )
      .join("")}</div></div>`;
  }
  function renderDocument(doc, comments) {
    const anchors = comments.filter(d => !d.stale && d.anchor.kind === "markdown");
    if (state.docMode === "source") {
      const starts = new Map(doc.blocks.map((block, index) => [block.start, index]));
      const endings = new Map();
      for (const draft of anchors) endings.set(draft.anchor.end, [...(endings.get(draft.anchor.end) ?? []), draft]);
      const rows = doc.source.split("\n").map((text, index) => {
        const n = index + 1, block = starts.get(n);
        return `<div class="source-doc-row" data-source-line="${n}">${block !== undefined ? button("block", n, null, "ln", `data-value="${block}" aria-label="Comment on ${doc.blocks[block].table ? "table row" : "block"} at line ${n}" ${state.reviewPending ? "disabled" : ""}`) : `<span class="ln" aria-hidden="true">${n}</span>`}<code>${esc(text || " ")}</code></div>${inline(endings.get(n) ?? [])}`;
      });
      return `<div class="markdown-preview" id="markdown-preview" data-theme="${view.mdTheme()}"><div class="source-doc">${rows.join("")}</div></div>`;
    }
    const headings = doc.blocks.flatMap(block => block.anchors ?? []);
    const outline = headings.length > 1 ? `<details class="document-outline"><summary>On this page</summary><nav aria-label="Document outline">${headings.map(({ id, text, level }) => `<button type="button" class="ghost" data-act="heading" data-value="${esc(id.replace(/^md-/, ""))}" data-level="${esc(level)}">${esc(text)}</button>`).join("")}</nav></details>` : "";
    const rows = [];
    let tableOpen = false;
    function closeTable() {
      if (tableOpen) rows.push("</tbody></table>");
      tableOpen = false;
    }
    for (const [i, block] of doc.blocks.entries()) {
      const here = anchors.filter(d => d.anchor.end === block.end);
      const attrs = `class="doc-block ${here.length ? "annotated" : ""}" data-block="${i}" data-block-key="${esc(block.hash ?? block.start)}"`;
      const label = block.table ? "table row" : "block";
      const add = button("block", "", "plus", "icon-btn block-add", `data-value="${i}" aria-label="Comment on ${label} at line ${block.start}" title="Comment on ${label}" ${state.reviewPending ? "disabled" : ""}`);
      if (block.table) {
        const { header, columns } = block.table;
        if (header) {
          closeTable();
          rows.push('<table class="doc-table"><thead>');
        }
        rows.push(block.html.replace("<tr>", `<tr ${attrs}>`).replace(/<(th|td)(?=[ >])/g, '<$1 class="block-content"').replace(/<\/tr>$/, `<td class="row-control">${add}</td></tr>`));
        if (header) {
          rows.push("</thead><tbody>");
          tableOpen = true;
        }
        if (here.length) rows.push(`<tr><td class="row-thread" colspan="${columns + 1}">${inline(here)}</td></tr>`);
      } else {
        closeTable();
        rows.push(`<div ${attrs}>${add}<div class="block-content">${block.html}</div></div>${inline(here)}`);
      }
    }
    closeTable();
    return `${outline}<div class="markdown-preview" id="markdown-preview" data-theme="${view.mdTheme()}"><article class="document">${rows.join("") || '<p class="hint">No rendered Markdown in this file.</p>'}</article></div>`;
  }
  function markPassages() {
    if (state.mode !== "markdown" || state.docMode !== "rendered") return;
    const blocks = view.data().blocks;
    const contents = [...$("main").querySelectorAll(".document [data-block]")].map(el => [...el.querySelectorAll(":scope > .block-content")]);
    for (const { stale, anchor } of view.drafts()) {
      if (stale || anchor.kind !== "markdown" || !anchor.selection) continue;
      const start = blocks.findIndex(block => block.start === anchor.start);
      const end = blocks.findIndex(block => block.end === anchor.end);
      if (start < 0 || end < start) continue;
      const { text, points } = markdownPassage(contents.slice(start, end + 1).flat());
      const needle = anchor.selection.replace(/\s+/g, " ").trim();
      const at = text.indexOf(needle);
      if (!needle || at < 0 || text.indexOf(needle, at + 1) >= 0) continue;
      const segments = new Map();
      for (const point of points.slice(at, at + needle.length)) {
        if (!point) continue;
        const [node, offset] = point;
        if (!segments.has(node)) segments.set(node, [offset, offset + 1]);
        else segments.get(node)[1] = offset + 1;
      }
      // Wrap text nodes independently to leave links, emphasis, and table structure intact.
      for (const [node, [from, to]] of segments) {
        if (node.parentElement.closest("mark")) continue;
        const range = document.createRange();
        range.setStart(node, from);
        range.setEnd(node, to);
        const mark = document.createElement("mark");
        mark.className = "doc-quote";
        range.surroundContents(mark);
      }
    }
  }
  const controlsFor = code =>
    `<div class="tabs" aria-label="File view">${
      code
        ? tabs(
            [
              ["unified", "Unified"],
              ["split", "Split"],
            ],
            view.diffMode(),
            "diff-mode",
          )
        : tabs(
            [
              ["rendered", "Rendered"],
              ["source", "Source"],
            ],
            state.docMode,
            "doc-mode",
          )
    }</div><label class="control wrap-control"><input type="checkbox" id="wrap-lines" ${view.wrapLines() ? "checked" : ""}> Wrap lines</label><label class="control text-size-control">Text size <select id="text-size">${Object.entries(
      view.textSizes,
    )
      .map(([size, label]) => opt(size, label, view.textSize()))
      .join("")}</select></label>`;
  const cardAttrs = () => `data-text-size="${view.textSize()}" ${view.wrapLines() ? "" : "data-no-wrap"}`;
  // Every changed file is a card in one scrolling page; a viewed file folds to its header.
  function fileCard(file) {
    const path = file.path,
      comments = view.drafts().filter(d => d.anchor.path === path),
      rows = file.hunks.flatMap(h => h.rows),
      seen = view.viewed().has(path),
      folded = view.folded().has(path);
    const bodyId = `file-body-${view.filePaths().indexOf(path)}`;
    const headerName = file.oldPath ? `${file.oldPath} → ${path}` : path;
    return `<section class="card file-card" data-path="${esc(path)}" aria-label="${esc(path)}" ${folded ? "data-folded" : ""} ${seen ? "data-viewed" : ""} ${cardAttrs()}><div class="card-bar"><div class="file-meta">${button("toggle-file", `<strong>${esc(headerName)}</strong>`, "chevron", "ghost fold", `data-value="${esc(path)}" aria-expanded="${!folded}" aria-controls="${bodyId}" aria-label="${folded ? "Expand" : "Collapse"} ${esc(path)}"`)}<span class="plus">+${rows.filter(r => r.kind === "add").length}</span><span class="minus">−${rows.filter(r => r.kind === "del").length}</span>${folded && comments.length ? tag(`${comments.length} ${comments.length === 1 ? "draft" : "drafts"}`, "amber") : ""}${state.changedSinceViewed.has(path) ? tag("Changed since viewed", "amber") : ""}</div>
      <div class="controls">${revealButton(path)}${button("viewed", `<span class="viewed-box">${icon("check")}</span>Viewed`, null, "ghost viewed-control", `data-value="${esc(path)}" aria-label="Viewed: ${esc(path)}" aria-pressed="${seen}" title="${seen ? "Unmark viewed" : "Mark viewed"} (V)"`)}${button("file-comment", "File comment", "comment", "ghost", `data-value="${esc(path)}" aria-label="Comment on ${esc(path)}"`)}${button("ask", "Ask Pi", null, "ghost", `data-value="${esc(path)}" aria-label="Ask Pi about ${esc(path)}" ${view.pendingMessage() ? "disabled" : ""}`)}</div></div>
      <div class="file-body" id="${bodyId}" ${folded ? "hidden" : ""}>${folded ? "" : `${inline(comments.filter(d => d.stale || d.anchor.kind === "file"))}${renderDiff(file, comments)}`}</div></section>`;
  }
  const card = path => [...$("main").querySelectorAll(".file-card")].find(el => el.dataset.path === path);
  function updateCurrentFile() {
    for (const row of $("sidebar").querySelectorAll(".file-row[aria-current]"))
      row.setAttribute("aria-current", String(row.dataset.value === state.file));
  }
  function updateCard(path, { focus } = {}) {
    const old = card(path);
    if (!old) return;
    const top = old.querySelector(".card-bar").getBoundingClientRect().top;
    old.outerHTML = fileCard(view.data().files.find(file => file.path === path));
    const next = card(path);
    if (focus) {
      const header = next.querySelector(".card-bar");
      window.scrollBy(0, header.getBoundingClientRect().top - top);
      header.querySelector(`[data-act="${focus}"]`)?.focus({ preventScroll: true });
    }
    const count = $("viewed-count");
    if (count) count.textContent = `${view.viewed().size}/${view.filePaths().length} viewed`;
  }
  function visibleFile() {
    const cards = $("main").querySelectorAll(".file-card");
    const top = $("main").querySelector(".code-controls")?.getBoundingClientRect().bottom ?? 0;
    let lo = 0, hi = cards.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (cards[mid].getBoundingClientRect().bottom <= Math.max(0, top)) lo = mid + 1;
      else hi = mid;
    }
    return cards[lo]?.dataset.path;
  }
  const scrollItems = ".file-card, .doc-block, .markdown-preview";
  const itemKey = el => JSON.stringify([el.dataset.path, el.dataset.blockKey, el.id]);
  function keepPlace(root) {
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const focusOwner = active?.closest(scrollItems);
    const outlineOpen = root.querySelector(".document-outline")?.open;
    const openDetails = new Set([...root.querySelectorAll(".block-content details[open]")].map(el => `${el.closest(".doc-block")?.dataset.blockKey}/${el.querySelector("summary")?.textContent}`));
    const focusKey = el => JSON.stringify([el.tagName, el.id, el.dataset.act, el.dataset.value, el.dataset.side]);
    const focus = active && focusKey(active);
    const parsed = [];
    for (const el of root.querySelectorAll(scrollItems)) {
      // When rendered, use the visible block rather than its encompassing preview.
      if (el.id === "markdown-preview" && el.querySelector(".doc-block")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.bottom <= 0) continue;
      if (rect.top >= innerHeight) break;
      parsed.push([itemKey(el), rect.top]);
      if (parsed.length === 3) break;
    }
    const offset = scrollY;
    return () => {
      const outline = root.querySelector(".document-outline");
      if (outline && outlineOpen) outline.open = true;
      for (const el of root.querySelectorAll(".block-content details"))
        if (openDetails.has(`${el.closest(".doc-block")?.dataset.blockKey}/${el.querySelector("summary")?.textContent}`)) el.open = true;
      if (focus) {
        const owner = focusOwner ? [...root.querySelectorAll(scrollItems)].find(el => itemKey(el) === itemKey(focusOwner)) : root;
        if (owner) [...owner.querySelectorAll("[data-act], [id], [tabindex]")].find(el => focusKey(el) === focus)?.focus({ preventScroll: true });
      }
      const items = [...root.querySelectorAll(scrollItems)];
      for (const [key, top] of parsed) {
        const el = items.find(el => itemKey(el) === key);
        if (!el) continue;
        window.scrollBy(0, el.getBoundingClientRect().top - top);
        return;
      }
      window.scrollTo(0, offset);
    };
  }
  function renderMain({ preserve = false } = {}) {
    const restore = preserve ? keepPlace($("main")) : undefined;
    const snap = view.data(),
      code = state.mode === "code",
      path = view.selectedPath(),
      w = state.workspace;
    const comments = view.drafts().filter(d => d.anchor.path === path);
    const pinned = code && state.source !== "unstaged";
    const title = snap?.title ?? (code ? "Review code changes" : "Review rendered Markdown");
    const quote = state.reattach?.quote;
    const reattachHint = state.reattach
      ? `<div class="snap-alert row">Select a new ${code ? "line or range" : "block or passage"} for the stale draft. ${button("cancel-reattach", "Cancel", null, "ghost")}${quote ? `<blockquote>${esc(quote.length > 180 ? `${quote.slice(0, 180)}…` : quote)}</blockquote>` : ""}</div>`
      : "";
    const commentNavigation = !code && comments.length
      ? button("comment-step", "Previous comment", null, "ghost", 'data-value="previous"') + button("comment-step", "Next comment", null, "ghost", 'data-value="next"')
      : "";
    const empty = state.loading
      ? "Loading review…"
      : state.error ||
        (snap
          ? state.source === "unstaged"
            ? "No unstaged changes. Staged changes aren’t included; choose Commit or Open pull request to review committed changes."
            : "This worktree has no changes for this target."
          : code
            ? "Select a source to review."
            : "No Markdown documents found. Git-ignored files are omitted at the root of a worktree.");
    const pr = snap?.pullRequest;
    const prLink = pr && /^https:\/\//.test(pr.url)
      ? `<p>${esc(pr.base.ref)} ← ${esc(pr.head.ref)} · <a href="${esc(pr.url)}" target="_blank" rel="noreferrer">Open PR #${pr.number} ↗</a></p>`
      : "";
    const fileByPath = code && snap ? new Map(snap.files.map(file => [file.path, file])) : null;
    const body =
      fileByPath?.size
        ? `<div class="card code-controls"><div class="note-bar"><div class="controls"><span id="viewed-count">${view.viewed().size}/${fileByPath.size} viewed</span>${button("fold-all", "Collapse all", null, "ghost")}${button("unfold-all", "Expand all", null, "ghost")}${button("shortcuts", "Shortcuts", null, "ghost")}</div><div class="controls">${controlsFor(true)}</div></div></div>${filePaths().map(path => fileCard(fileByPath.get(path))).join("")}`
        : snap && !code && path
          ? `<section class="card document-card" aria-label="${esc(path)}" ${cardAttrs()}><div class="card-bar"><div class="file-meta">${icon("doc")}<strong>${esc(path)}</strong></div>
      <div class="controls">${controlsFor(false)}${revealButton(path)}${button("file-comment", "File comment", "comment", "ghost", state.reviewPending ? "disabled" : "")}${commentNavigation}</div></div>
      <div class="note-bar"><span>${state.docMode === "rendered" ? "Select text within a block or use + to comment" : "Select a block’s first line to comment · Select Rendered to annotate passages"}</span><span id="selection-status" role="status"></span></div>
      ${renderDocument(snap, comments)}${inline(comments.filter(d => d.stale || d.anchor.kind === "file"))}</section>`
          : `<div class="card empty-state" role="${state.error ? "alert" : "status"}">${esc(empty)}</div>`;
    $("main").innerHTML =
      `<div class="main-inner" data-diff-mode="${code ? view.diffMode() : ""}"><div class="crumb">${icon("folder")}<strong>${esc(w?.name)}</strong>${w?.branch ? ` / ${esc(w.branch)}` : ""}${tag(code ? "Code review" : "Markdown review")}</div>
    <div class="hero"><div><h1 tabindex="-1">${esc(title)}</h1><p>${esc(snap?.description)}</p>${code && snap?.stats ? `<p class="diffstat"><span class="plus">+${snap.stats.additions}</span> <span class="minus">−${snap.stats.deletions}</span></p>` : ""}${prLink}${snap ? `<div class="revisions"><code title="${esc(snap.revision)}">${esc(snap.revision.replace(/[\da-f]{40,64}/gi, x => x.slice(0, 8)))}</code></div>` : ""}</div>
    <div class="controls">${pinned && snap ? tag("Pinned snapshot") : ""}${button("refresh", "Refresh", "refresh", "btn", state.loading || state.pending ? "disabled" : "")}</div></div>
    ${code && pr ? prContext(pr, name => prSections.has(JSON.stringify([pr.url, name]))) : ""}
    ${state.stale ? `<div class="snap-alert" role="status">Couldn’t refresh. Showing the last loaded version${state.updatedAt ? ` from ${esc(new Date(state.updatedAt).toLocaleTimeString())}` : ""}. ${esc(state.stale)}</div>` : ""}
    ${snap?.warning ? `<div class="snap-alert">${esc(snap.warning)}</div>` : ""}${snap?.truncation?.hunks ? `<div class="snap-alert">The initial preview skipped ${snap.truncation.rows} lines in ${snap.truncation.hunks} hunks across ${snap.truncation.files} files.${snap.files.some(file => file.deferred) ? " Use Load diff on individual files." : ""}${prLink ? " The full diff is on GitHub." : " Use Git for patches above the file limit."}</div>` : ""}${reattachHint}
    ${body}
    <footer>Local to this Pi session · Read-only review browser</footer></div>`;
    if (snap) markPassages();
    for (const details of $("main").querySelectorAll("details[data-pr-section]"))
      details.addEventListener("toggle", () => {
        const key = JSON.stringify([pr.url, details.dataset.prSection]);
        if (details.open) prSections.add(key);
        else prSections.delete(key);
      });
    const controls = $("main").querySelector(".code-controls, .document-card > .card-bar");
    stickyObserver.disconnect();
    const size = () => document.documentElement.style.setProperty("--review-controls-height", `${controls?.offsetHeight ?? 0}px`);
    size();
    if (controls) stickyObserver.observe(controls);
    restore?.();
  }
  const stickyObserver = new ResizeObserver(([entry]) => {
    if (entry?.target.isConnected) document.documentElement.style.setProperty("--review-controls-height", `${entry.target.offsetHeight}px`);
  });
  function render(options) {
    renderSidebar();
    renderMain(options);
    renderRail();
  }
  return {
    render,
    renderToolbar,
    renderSidebar,
    renderMain,
    renderRail,
    syncFilePanel,
    syncRailPanel,
    filePaths,
    fileRow,
    expandFileParents,
    card,
    updateCard,
    updateCurrentFile,
    visibleFile,
    currentPath,
    pathLabel,
    folderStates,
    folderKey,
    fillFolder: (path, depth, items) => fillFolder(path, depth, items),
  };
}
