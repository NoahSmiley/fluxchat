import { useUIStore } from "@/stores/ui.js";
import { resolveThemeColors, THEME_KEYS, type ActiveTheme, type CustomTheme } from "@/lib/themes.js";

/**
 * Sets the theme's 14 variables on <html>, or clears them to fall back to the stylesheet (Liminal).
 * Every other token (soft and line tints, hover modifiers, radii) derives from these in
 * src/styles/base.css, so nothing else needs setting here.
 */
export function applyTheme({ activeTheme, customThemes }: { activeTheme: ActiveTheme; customThemes: CustomTheme[] }) {
  const root = document.documentElement;
  root.dataset.theme = activeTheme.type === "preset" ? activeTheme.id : "custom";

  const colors = resolveThemeColors(activeTheme, customThemes);
  for (const key of THEME_KEYS) {
    if (colors) root.style.setProperty(key, colors[key]);
    else root.style.removeProperty(key);
  }
}

/** Keeps the document's CSS variables in sync with the chosen theme. */
export function initThemeApplicator() {
  applyTheme(useUIStore.getState());
  useUIStore.subscribe((state, prev) => {
    if (state.activeTheme !== prev.activeTheme || state.customThemes !== prev.customThemes) applyTheme(state);
  });
}
