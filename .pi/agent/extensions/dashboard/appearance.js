export const preferenceKey = "pi-review-preferences";
export const uiThemes = { system: "System", graphite: "Graphite", mocha: "Catppuccin Mocha", paper: "Light" };
export const defaultUiTheme = "mocha";
export const choice = (choices, value) => (typeof value === "string" && Object.hasOwn(choices, value) ? value : "");
export const osTheme = matchMedia("(prefers-color-scheme: dark)");

export function readPreferences() {
  try {
    return JSON.parse(localStorage.getItem(preferenceKey)) ?? {};
  } catch {
    return {};
  }
}

export function writePreference(key, value) {
  const preferences = { ...readPreferences() };
  if (value === "") delete preferences[key];
  else preferences[key] = value;
  try {
    localStorage.setItem(preferenceKey, JSON.stringify(preferences));
  } catch {
    /* Preferences still work in this tab. */
  }
}

export function applyUiTheme(theme) {
  document.documentElement.dataset.theme = theme === "system" ? (osTheme.matches ? "graphite" : "paper") : theme;
}

export function initAppearance(api, onDefaults) {
  const $ = id => document.getElementById(id);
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
      onDefaults?.(defaults);
      applyAppearance();
    })
    .catch(() => {});
}
