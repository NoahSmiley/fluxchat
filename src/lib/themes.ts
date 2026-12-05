export interface ThemeColors {
  "--bg-primary": string;
  "--bg-secondary": string;
  "--bg-tertiary": string;
  "--bg-hover": string;
  "--bg-input": string;
  "--text-primary": string;
  "--text-secondary": string;
  "--text-muted": string;
  "--accent": string;
  "--accent-hover": string;
  "--danger": string;
  "--border": string;
  "--radius": string;
  "--radius-lg": string;
}

type PresetId = "liminal" | "minimal";

export interface PresetTheme {
  type: "preset";
  id: PresetId;
  name: string;
  colors: ThemeColors;
}

export interface CustomTheme {
  type: "custom";
  id: string;
  name: string;
  colors: ThemeColors;
}

export type ActiveTheme = { type: "preset"; id: PresetId } | { type: "custom"; id: string };

/** The default theme. Its colors are the stylesheet's :root values (src/styles/base.css); keep them equal. */
export const LIMINAL_THEME: PresetTheme = {
  type: "preset",
  id: "liminal",
  name: "Liminal",
  colors: {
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
  },
};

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

export const PRESET_THEMES: PresetTheme[] = [LIMINAL_THEME, MINIMAL_THEME];

export const THEME_COLOR_LABELS: Record<keyof ThemeColors, string> = {
  "--bg-primary": "Background",
  "--bg-secondary": "Surface",
  "--bg-tertiary": "Surface Alt",
  "--bg-hover": "Hover",
  "--bg-input": "Input",
  "--text-primary": "Text",
  "--text-secondary": "Text Secondary",
  "--text-muted": "Text Muted",
  "--accent": "Accent",
  "--accent-hover": "Accent Hover",
  "--danger": "Danger",
  "--border": "Border",
  "--radius": "Radius",
  "--radius-lg": "Radius Large",
};

export const THEME_KEYS = Object.keys(THEME_COLOR_LABELS) as (keyof ThemeColors)[];

/** The colors to set on the document, or null to keep the stylesheet's (Liminal). */
export function resolveThemeColors(activeTheme: ActiveTheme, customThemes: CustomTheme[]): ThemeColors | null {
  if (activeTheme.type === "preset") return activeTheme.id === "minimal" ? MINIMAL_THEME.colors : null;
  return customThemes.find((t) => t.id === activeTheme.id)?.colors ?? null;
}
