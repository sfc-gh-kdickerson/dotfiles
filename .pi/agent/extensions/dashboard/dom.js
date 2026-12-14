export const $ = id => document.getElementById(id);
export const esc = value =>
  String(value ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const icons = {
  branch: '<circle cx="5" cy="4" r="2"/><circle cx="5" cy="12" r="2"/><circle cx="11" cy="4" r="2"/><path d="M5 6v4m6-4c0 3-3 4-6 4"/>',
  diff: '<path d="m5 4-4 4 4 4m6-8 4 4-4 4M9 2 7 14"/>',
  doc: '<path d="M4 2h5l3 3v9H4zm5 0v4h3M6 8h4M6 11h4"/>',
  folder: '<path d="M2 4h5l1.5 2H14v6H2z"/>',
  panel: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6 3v10"/>',
  rail: '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M10 3v10"/>',
  search: '<circle cx="7" cy="7" r="4"/><path d="m10 10 3 3"/>',
  sun: '<circle cx="8" cy="8" r="3"/><path d="M8 1v2m0 10v2M1 8h2m10 0h2M3 3l1.5 1.5m7 7L13 13M3 13l1.5-1.5m7-7L13 3"/>',
  chevron: '<path d="m6 4 4 4-4 4"/>',
  refresh: '<path d="M13.5 6a5.6 5.6 0 0 0-9.3-2L2.5 6m0-4v4h4m-4 4a5.6 5.6 0 0 0 9.3 2l1.7-2m0 4v-4h-4"/>',
  comment: '<path d="M13.5 2.5h-11v8h3v3l4-3h4z"/>',
  plus: '<path d="M8 3v10M3 8h10"/>',
  arrow: '<path d="M2 8h11m-4-4 4 4-4 4"/>',
  check: '<path d="m3 8 3 3 7-7"/>',
  close: '<path d="m4 4 8 8m0-8-8 8"/>',
  layers: '<path d="m8 2 6 3-6 3-6-3 6-3zm-6 6 6 3 6-3m-12 3 6 3 6-3"/>',
};
export const icon = name => (name ? `<svg viewBox="0 0 16 16" aria-hidden="true">${icons[name]}</svg>` : "");
export const opt = (value, name, current) => `<option value="${esc(value)}" ${value === current ? "selected" : ""}>${esc(name)}</option>`;
export const button = (action, label, symbol, style = "btn", attrs = "") =>
  `<button type="button" class="${style}" data-act="${action}" ${attrs}>${icon(symbol)}${label}</button>`;
export const tag = (text, style = "") => `<span class="tag ${style}">${esc(text)}</span>`;
export const tabs = (items, current, action) =>
  items.map(([id, label, symbol]) => button(action, label, symbol, "", `data-value="${id}" aria-pressed="${id === current}"`)).join("");
export const where = a =>
  a.kind === "file"
    ? `${a.path} · file`
    : `${a.path} · ${a.kind === "diff" ? `${a.side} ` : ""}L${a.start}${a.end === a.start ? "" : `–${a.end}`}`;
