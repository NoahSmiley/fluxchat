import { useUIStore } from "@/stores/ui.js";

type PresetId = "liminal" | "minimal";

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
interface PresetTheme { type: "preset"; id: PresetId; name: string; colors: ThemeColors }
export interface CustomTheme { type: "custom"; id: string; name: string; colors: ThemeColors }
export type ActiveTheme = { type: "preset"; id: PresetId } | { type: "custom"; id: string };

export const LIMINAL_THEME: PresetTheme = { type: "preset", id: "liminal", name: "Liminal", colors: LIMINAL_COLORS };

const MINIMAL_THEME: PresetTheme = {
  type: "preset",
  id: "minimal",
  name: "Minimal",
  colors: {
    "--bg-primary": "#000000",
    "--bg-secondary": "#000000",
    "--bg-tertiary": "#0a0a0a",
    "--bg-hover": "#0f0f0f",
    "--bg-input": "#050505",
    "--text-primary": "#f5f5f5",
    "--text-secondary": "#777777",
    "--text-muted": "#444444",
    "--accent": "#ffffff",
    "--accent-hover": "#cccccc",
    "--danger": "#ff4444",
    "--border": "#0f0f0f",
    "--radius": "2px",
    "--radius-lg": "4px",
  },
};

export const PRESET_THEMES = [LIMINAL_THEME, MINIMAL_THEME];
export const THEME_KEYS = Object.keys(LIMINAL_COLORS) as (keyof ThemeColors)[];

/**
 * Sets the theme's 14 variables on <html>, or clears them to fall back to the stylesheet (Liminal).
 * Every other token (soft and line tints, hover modifiers, radii) derives from these in
 * src/styles/base.css, so nothing else needs setting here.
 */
export function applyTheme({ activeTheme, customThemes }: { activeTheme: ActiveTheme; customThemes: CustomTheme[] }) {
  const root = document.documentElement;
  root.dataset.theme = activeTheme.type === "preset" ? activeTheme.id : "custom";
  const colors = activeTheme.type === "custom"
    ? customThemes.find((t) => t.id === activeTheme.id)?.colors
    : activeTheme.id === "minimal" ? MINIMAL_THEME.colors : undefined;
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
