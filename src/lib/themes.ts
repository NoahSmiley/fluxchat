import { useUIStore } from "@/stores/ui.js";

/** The default theme's colors: the stylesheet's :root values (src/styles/base.css); keep them equal. */
const LIMINAL_COLORS = {
  "--bg-primary": "#090a0b",
  "--bg-secondary": "#0d0e10",
  "--bg-tertiary": "#121316",
  "--bg-hover": "#191a1e",
  "--bg-input": "#0f1013",
  "--text-primary": "#ededef",
  "--text-secondary": "#a3a6ad",
  "--text-muted": "#6e717a",
  "--accent": "#22d3ee",
  "--accent-hover": "#67e8f9",
  "--danger": "#f2555a",
  "--border": "#1c1e22",
  "--radius": "10px",
  "--radius-lg": "14px",
};

export type ThemeColors = Record<keyof typeof LIMINAL_COLORS, string>;
interface PresetTheme { type: "preset"; id: "liminal"; name: string; colors: ThemeColors }
export interface CustomTheme { type: "custom"; id: string; name: string; colors: ThemeColors }
export type ActiveTheme = { type: "preset"; id: "liminal" } | { type: "custom"; id: string };

export const LIMINAL_THEME: PresetTheme = { type: "preset", id: "liminal", name: "Liminal", colors: LIMINAL_COLORS };

export const PRESET_THEMES = [LIMINAL_THEME];
export const THEME_KEYS = Object.keys(LIMINAL_COLORS) as (keyof ThemeColors)[];

/**
 * Sets a custom theme's 14 variables on <html>, or clears them to fall back to the stylesheet
 * (Liminal, the only preset). Every other token (soft and line tints, hover modifiers, radii)
 * derives from these in src/styles/base.css, so nothing else needs setting here.
 */
function applyTheme({ activeTheme, customThemes }: { activeTheme: ActiveTheme; customThemes: CustomTheme[] }) {
  const root = document.documentElement;
  const colors = activeTheme.type === "custom" ? customThemes.find((t) => t.id === activeTheme.id)?.colors : undefined;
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
