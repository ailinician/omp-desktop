// tweaks/use-tweaks.js — source-of-truth hook for tweak values.
// Persists to localStorage under the key below; merged over defaults
// so new keys added to TWEAK_DEFAULTS are picked up on first load.

// Wrapped in an IIFE so `useTweaks` doesn't leak into document scope.
(function () {

// app/i18n.js reads the stored `locale` from this key before React mounts
// (its TWEAKS_KEY): rename both together.
const STORAGE_KEY = "omp-desktop:tweaks";
const WINDOW_ID = window.__TAURI__?.window?.getCurrentWindow?.().label ?? "main";
const WINDOW_KEYS = ["layout", "sidebar", "sidebarWidth", "splitWidth", "railWidth", "treeWidth", "filesWidth", "browserWidth"];

function _load(defaults) {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return defaults;
    const { windowLayouts, ...shared } = JSON.parse(raw);
    if (WINDOW_ID !== "main") for (const key of WINDOW_KEYS) delete shared[key];
    return { ...defaults, ...shared, ...windowLayouts?.[WINDOW_ID] };
  } catch {
    return defaults;
  }
}

function _save(values, defaults) {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}");
    const layouts = stored.windowLayouts ?? {};
    if (WINDOW_ID !== "main" && !layouts.main) {
      layouts.main = {};
      for (const key of WINDOW_KEYS) layouts.main[key] = stored[key] ?? defaults[key];
    }
    const local = {};
    const saved = { ...values, windowLayouts: layouts };
    for (const key of WINDOW_KEYS) { local[key] = values[key]; delete saved[key]; }
    layouts[WINDOW_ID] = local;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(saved));
  } catch {}
}

function useTweaks(defaults) {
  const [values, setValues] = React.useState(() => _load(defaults));
  React.useEffect(() => {
    const changed = event => {
      if (event.key !== STORAGE_KEY) return;
      const next = _load(defaults);
      setValues(next);
      window.dispatchEvent(new CustomEvent("tweakchange", { detail: next }));
    };
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [defaults]);

  const setTweak = React.useCallback((keyOrEdits, val) => {
    const edits = typeof keyOrEdits === "object" && keyOrEdits !== null
      ? keyOrEdits : { [keyOrEdits]: val };
    setValues(prev => {
      const next = { ..._load(defaults), ...edits };
      _save(next, defaults);
      return next;
    });
    window.dispatchEvent(new CustomEvent("tweakchange", { detail: edits }));
  }, []);

  return [values, setTweak];
}

window.useTweaks = useTweaks;
// The stored tweaks merged over `defaults` (TWEAK_DEFAULTS when omitted),
// for code outside React that needs a value before any component mounts:
// live.js reads the session prefs at load, before the boot tab restore.
window.OMP_TWEAKS_STORE = Object.freeze({
  read(defaults = window.TWEAK_DEFAULTS) { return _load(defaults); },
});
})();
