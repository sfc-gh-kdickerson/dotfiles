import { applyUiTheme, choice, defaultUiTheme, osTheme, preferenceKey, readPreferences, uiThemes, writePreference } from "./appearance.js";
import { $, icon } from "./dom.js";
import { createSessionFetch, requestTimeoutMs } from "./session.js";
const capability = location.hash.slice(1);
const sessionFetch = createSessionFetch(capability, {
  epoch: document.querySelector("meta[name=pi-session]")?.content,
  timeoutMs: requestTimeoutMs,
});
const [folder = "", ...rest] = location.search.slice(1).split("&");
const pick = keys => rest.filter(part => !keys.some(key => part.startsWith(`${key}=`)));
const md = rest.find(part => part.startsWith("md="));
$("context-link").search = location.search;
$("code-link").search = `?${[folder, ...pick(["md", "view"]), "view=code"].join("&")}`;
$("markdown-link").search = `?${[folder, ...pick(["md", "view"]), md ?? "md="].join("&")}`;
$("context-link").hash = $("code-link").hash = $("markdown-link").hash = $("visualizations-link").hash = capability;

async function api(path, body) {
  const response = await sessionFetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: body === undefined ? {} : { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result?.error ?? "Dashboard request failed.");
  return result;
}

let files = [];
let selectedFile;
let loadedFiles = false;
let disposed = false;
let scanGeneration = 0;
let previewGeneration = 0;

function showScanError(message = "") {
  $("visualizations-error").textContent = message;
  $("visualizations-error").hidden = !message;
}
function showPreviewError(message = "") {
  $("visualizations-preview-error").textContent = message;
  $("visualizations-preview-error").hidden = !message;
}
const previewFrame = $("visualizations-preview");
const expandButton = $("visualizations-expand-preview");
function setPreviewExpanded(expanded) {
  document.body.classList.toggle("visualizations-preview-expanded", expanded);
  expandButton.textContent = expanded ? "Restore layout" : "Expand preview";
}
expandButton.addEventListener("click", () => {
  setPreviewExpanded(!document.body.classList.contains("visualizations-preview-expanded"));
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && document.body.classList.contains("visualizations-preview-expanded")) {
    setPreviewExpanded(false);
    expandButton.focus();
  }
});

function renderFiles() {
  const list = $("visualizations-files");
  if (!files.length) {
    const empty = document.createElement("li");
    empty.className = "context-meta";
    empty.textContent = loadedFiles ? "No HTML visualizations found." : "Loading…";
    list.replaceChildren(empty);
    return;
  }
  list.replaceChildren(
    ...files.map(file => {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "visualizations-file";
      button.textContent = file;
      button.setAttribute("aria-pressed", String(file === selectedFile));
      button.addEventListener("click", () => selectFile(file));
      item.append(button);
      return item;
    }),
  );
}
function clearPreview(message) {
  previewGeneration++;
  previewFrame.removeAttribute("src");
  previewFrame.hidden = true;
  setPreviewExpanded(false);
  expandButton.hidden = true;
  $("visualizations-selected").textContent = "";
  $("visualizations-preview-status").textContent = message;
  $("visualizations-preview-status").hidden = false;
  showPreviewError();
}
async function loadPreview(file) {
  const request = ++previewGeneration;
  previewFrame.removeAttribute("src");
  previewFrame.hidden = true;
  expandButton.hidden = !document.body.classList.contains("visualizations-preview-expanded");
  $("visualizations-selected").textContent = file;
  $("visualizations-preview-status").textContent = `Loading ${file}…`;
  $("visualizations-preview-status").hidden = false;
  showPreviewError();
  try {
    const result = await api("visualizations/preview", { file });
    if (disposed || request !== previewGeneration || selectedFile !== file || !files.includes(file)) return;
    if (typeof result?.url !== "string") throw new Error("The preview response did not include a URL.");
    previewFrame.src = result.url;
    previewFrame.hidden = false;
    expandButton.hidden = false;
    $("visualizations-preview-status").hidden = true;
  } catch (error) {
    if (disposed || request !== previewGeneration || selectedFile !== file) return;
    $("visualizations-preview-status").hidden = true;
    showPreviewError(`Could not load ${file}: ${error.message}`);
  }
}
function selectFile(file) {
  if (disposed || !files.includes(file)) return;
  selectedFile = file;
  for (const button of $("visualizations-files").querySelectorAll("button")) {
    button.setAttribute("aria-pressed", String(button.textContent === selectedFile));
  }
  void loadPreview(file);
}
async function refreshFiles() {
  if (disposed) return;
  const scan = ++scanGeneration;
  const refresh = $("visualizations-refresh");
  refresh.disabled = true;
  refresh.textContent = "Refreshing…";
  showScanError();
  if (!loadedFiles) {
    $("visualizations-directory").textContent = "Loading visualizations…";
    renderFiles();
  }
  try {
    const result = await api("visualizations");
    if (disposed || scan !== scanGeneration) return;
    if (typeof result?.directory !== "string" || !Array.isArray(result.files) || !result.files.every(file => typeof file === "string"))
      throw new Error("The visualization list response is invalid.");
    files = result.files;
    loadedFiles = true;
    $("visualizations-directory").textContent = `Directory: ${result.directory}`;
    const priorSelection = selectedFile;
    if (priorSelection && !files.includes(priorSelection)) selectedFile = undefined;
    renderFiles();
    if (selectedFile) void loadPreview(selectedFile);
    else if (priorSelection) clearPreview("The selected file is no longer available.");
    else clearPreview(files.length ? "Select a file to preview it." : "No visualizations to preview.");
  } catch (error) {
    if (disposed || scan !== scanGeneration) return;
    showScanError(`Could not load visualizations: ${error.message}`);
    if (!loadedFiles) {
      $("visualizations-directory").textContent = "Visualization directory unavailable";
      const item = document.createElement("li");
      item.className = "context-meta";
      item.textContent = "Could not load the file list. Use Refresh to try again.";
      $("visualizations-files").replaceChildren(item);
    }
  } finally {
    if (!disposed && scan === scanGeneration) {
      refresh.disabled = false;
      refresh.textContent = "Refresh";
    }
  }
}
$("visualizations-refresh").addEventListener("click", () => void refreshFiles());

const filesPanel = $("visualizations-file-panel");
const filesToggle = $("visualizations-toggle-files");
const filesHide = $("visualizations-hide-files");
const filesEdge = $("visualizations-files-edge");
const narrow = matchMedia("(max-width: 550px)");
let filesHidden = readPreferences().visualizationsFilesHidden;
function syncFilesPanel() {
  const hidden = filesHidden ?? narrow.matches;
  filesPanel.hidden = hidden;
  filesEdge.hidden = !hidden;
  filesToggle.setAttribute("aria-expanded", String(!hidden));
  filesToggle.title = hidden ? "Show file panel" : "Hide file panel";
}
filesToggle.insertAdjacentHTML("afterbegin", icon("panel"));
filesHide.innerHTML = icon("panel");
filesEdge.innerHTML = icon("chevron");
for (const control of [filesToggle, filesHide, filesEdge]) {
  control.addEventListener("click", () => {
    filesHidden = !filesPanel.hidden;
    writePreference("visualizationsFilesHidden", filesHidden);
    syncFilesPanel();
    if (control !== filesToggle) filesToggle.focus();
  });
}
narrow.addEventListener("change", syncFilesPanel);
syncFilesPanel();

window.addEventListener("pagehide", () => {
  disposed = true;
  scanGeneration++;
  previewGeneration++;
});
window.addEventListener("pageshow", event => {
  if (!event.persisted) return;
  disposed = false;
  void refreshFiles();
});
void refreshFiles();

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
    applyAppearance();
  })
  .catch(() => {});
