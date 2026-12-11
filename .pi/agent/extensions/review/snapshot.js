import { $ } from "./dom.js";

// The review page's snapshot, worktree, and background-sync state. Rendering and annotation read it through `view`.
export function createSnapshot(view) {
  const state = view.state;
  let controller;
  let cancelLoad;
  function currentTarget() {
    if (state.mode === "markdown") return state.path ? { mode: "markdown", path: state.path } : undefined;
    return state.source === "pr" ? { mode: "code", source: "pr" } : { mode: "code", source: state.source, ref: state.refs[state.source] ?? "" };
  }
  function busy(on) {
    $("main").inert = on;
    if (on) $("main").setAttribute("aria-busy", "true");
    else $("main").removeAttribute("aria-busy");
  }
  function unavailableDocument(error) {
    if (state.mode !== "markdown" || error.status !== 404) return false;
    state.current = null;
    state.error = error.message;
    state.stale = "";
    return true;
  }
  // `keep` leaves the current view on screen, dimmed and inert, until the next one is ready.
  async function load({ refresh = false, documents = false, keep = refresh, focus = false, fragment = "" } = {}) {
    if (state.pending) return;
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    const previous = state.current;
    const kept = keep && !!previous;
    if (!kept || !refresh) state.current = null;
    state.error = state.stale = "";
    state.loading = true;
    state.reattach = null;
    view.resetSelection();
    busy(kept);
    $("cancel-load").hidden = false;
    cancelLoad = () => {
      controller.abort();
      cancelLoad = undefined;
      state.loading = false;
      busy(false);
      $("cancel-load").hidden = true;
      if (kept && refresh) state.stale = "Refresh cancelled.";
      else state.error = "Loading cancelled. Select Refresh to try again.";
      view.render({ preserve: kept && refresh });
      $("main").querySelector('[data-act="refresh"]')?.focus({ preventScroll: true });
    };
    if (!kept) view.render();
    else if (refresh && $("main").contains(document.activeElement)) $("main").focus({ preventScroll: true });
    const w = state.workspace;
    if (!w) return;
    try {
      if (state.mode === "markdown" && (documents || refresh)) {
        const [listing, info] = await Promise.all([
          view.api("documents", { workspace: w.id, grouped: true, fresh: refresh }, signal),
          view.api("document-drafts", { workspace: w.id }, signal),
        ]);
        if (signal.aborted) return;
        state.docs = listing.paths;
        state.changedDocuments = listing.changed;
        if (!state.path) state.path = listing.changed[0] ?? listing.paths[0] ?? null;
        view.updateDocumentDrafts(info);
      }
      view.syncView();
      const target = currentTarget();
      if (!target) return;
      const result = await view.api("snapshot", { workspace: w.id, target, cached: !refresh }, signal);
      if (signal.aborted) return;
      accept(result);
      if (refresh) view.toast(previous?.data.id === result.data.id ? "Snapshot is up to date." : "Snapshot refreshed.");
      // A remembered snapshot shows at once; confirm it against the worktree right after.
      if (result.cached) queueMicrotask(() => void sync());
    } catch (error) {
      if (!signal.aborted && !unavailableDocument(error)) {
        if (kept && refresh) state.stale = error.message;
        else state.error = error.message;
      }
    } finally {
      if (!signal.aborted) {
        state.loading = false;
        busy(false);
        $("cancel-load").hidden = true;
        cancelLoad = undefined;
        view.render({ preserve: kept && refresh });
        if (focus || fragment) focusDocument(state.error ? "" : fragment);
        if (kept && refresh && document.activeElement === $("main"))
          $("main").querySelector('[data-act="refresh"]')?.focus({ preventScroll: true });
        $("finder")?.dispatchEvent(new Event("input"));
      }
    }
  }
  function accept(result) {
    const snap = result.data;
    if (snap.mode === "code" && !snap.files.some(f => f.path === state.file)) state.file = snap.files[0]?.path;
    const previous = state.current;
    state.current = result;
    if (snap.mode === "code") {
      if (previous?.key === result.key) {
        const loaded = new Map(previous.data.files.filter(file => file.deferred === false).map(file => [file.path, file]));
        snap.files = snap.files.map(file => {
          const old = loaded.get(file.path);
          return file.deferred && old?.fingerprint === file.fingerprint ? old : file;
        });
      }
      view.reconcileViewed(result);
    } else view.updateDocumentDrafts(result);
    state.updatedAt = Date.now();
    state.error = state.stale = "";
  }
  function focusDocument(fragment = "") {
    const heading = fragment && $(`md-${fragment}`);
    if (fragment && !heading) view.toast(`Heading not found: ${fragment}`);
    const target = heading || $("main").querySelector("h1");
    if (heading) heading.tabIndex = -1;
    target?.focus({ preventScroll: true });
    if (heading) heading.scrollIntoView({ block: "start" });
    else window.scrollTo(0, 0);
  }
  // Unstaged changes and Markdown follow the worktree; commits and PRs update when Pi finishes a message.
  const followsWorktree = () => state.mode === "markdown" || state.source === "unstaged";
  let syncing = false;
  const userBusy = () =>
    state.loading || state.pending || state.reattach || state.selection || $("dialog").open || !!getSelection()?.toString();
  async function sync() {
    const current = state.current,
      w = state.workspace,
      target = currentTarget();
    if (syncing || !w || document.hidden || userBusy()) return;
    if (!current && state.mode !== "markdown") return;
    syncing = true;
    const currentView = () => state.workspace === w && state.current === current && !userBusy() && state.mode === (target?.mode ?? "markdown") &&
      (state.mode !== "markdown" || currentTarget()?.path === target?.path);
    try {
      if (state.mode === "markdown") {
        const listing = await view.api("documents", { workspace: w.id, grouped: true });
        if (!currentView()) return;
        if (JSON.stringify(listing.paths) !== JSON.stringify(state.docs) || JSON.stringify(listing.changed) !== JSON.stringify(state.changedDocuments)) {
          state.docs = listing.paths;
          state.changedDocuments = listing.changed;
          view.renderSidebar();
          view.renderRail();
        }
        if (!target && listing.paths.length) {
          await load({ documents: true });
          return;
        }
        if (!current && !listing.paths.includes(target?.path)) return;
      }
      if (!target) return;
      const result = await view.api("snapshot", { workspace: w.id, target, known: current?.data.id });
      if (!currentView()) return;
      if (result.unchanged) {
        const previousVersion = current.version;
        const previousReview = state.reviewVersion;
        const previousPending = state.reviewPending;
        Object.assign(current, result);
        if (!view.codeMode()) view.updateDocumentDrafts(result);
        const draftsChanged = previousVersion !== current.version;
        const pendingChanged = previousPending !== state.reviewPending;
        if (draftsChanged || previousReview !== state.reviewVersion || pendingChanged) {
          view.renderSidebar();
          view.renderRail();
        }
        if (state.stale || draftsChanged || pendingChanged) {
          state.stale = "";
          view.renderMain({ preserve: true });
        }
        return;
      }
      const before = current?.drafts.filter(d => d.stale).length ?? 0;
      accept(result);
      const stale = result.drafts.filter(d => d.stale).length;
      view.render({ preserve: true });
      if (stale > before) view.toast(`${stale} ${stale === 1 ? "draft needs" : "drafts need"} reattaching after the file changed.`);
      else if (result.data.mode === "markdown") view.toast("Document updated.");
    } catch (error) {
      if (!currentView()) return;
      const errorChanged = state.error !== error.message;
      if (unavailableDocument(error)) {
        if (current || errorChanged) view.render({ preserve: true });
      } else if (current && !state.stale) {
        state.stale = error.message;
        view.renderMain({ preserve: true });
      }
    } finally {
      syncing = false;
    }
  }
  document.addEventListener("submit", e => {
    if (e.target.id !== "ref-form") return;
    e.preventDefault();
    state.refs[state.source] = $("ref").value.trim();
    void load();
  });
  return {
    load,
    cancel: () => cancelLoad?.(),
    sync,
    followsWorktree,
    currentTarget,
    openFile(path, { focus = true, fragment = "", remember = true } = {}) {
      view.resetSelection();
      state.reattach = null;
      view.expandFileParents(path);
      if (view.codeMode()) {
        state.file = path;
        if (view.folded().delete(path)) {
          view.saveFileState();
          view.updateCard(path);
        }
        view.renderSidebar();
        const card = view.fileCard(path);
        if (focus) card?.querySelector('[data-act="toggle-file"]')?.focus({ preventScroll: true });
        card?.scrollIntoView({ block: "start" });
      } else if (state.path !== path || !view.data()) {
        state.path = path;
        for (const row of $("sidebar").querySelectorAll(".file-row[aria-current]"))
          row.setAttribute("aria-current", String(row.dataset.value === path));
        if (remember) view.syncView({ push: true });
        void load({ keep: true, focus, fragment });
      } else if (focus || fragment) focusDocument(fragment);
    },
  };
}
