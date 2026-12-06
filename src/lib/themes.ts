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
  "--text-muted": "#82858e",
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

// ── Color math: WCAG 2 contrast on #rrggbb values ──

type Rgb = [number, number, number];

function parseHex(value: string): Rgb | null {
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(value.trim());
  return m ? [parseInt(m[1], 16), parseInt(m[2], 16), parseInt(m[3], 16)] : null;
}
const toHex = (c: Rgb) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, "0")).join("")}`;
/** `a` moved toward `b` by `t` (0 to 1), as color-mix(in srgb) does. */
const mix = (a: Rgb, b: Rgb, t: number): Rgb => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];

function luminance(c: Rgb): number {
  const [r, g, b] = c.map((v) => {
    const s = v / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** The WCAG contrast ratio of two #rrggbb colors, 1 to 21; null if either isn't one. */
export function contrast(a: string, b: string): number | null {
  const x = parseHex(a);
  const y = parseHex(b);
  if (!x || !y) return null;
  const [hi, lo] = [luminance(x), luminance(y)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** WCAG AA for body-size text. */
const AA = 4.5;
/** The surfaces text sits on: the page, sidebars, raised layers, hovered rows on them, fields. */
const SURFACES: (keyof ThemeColors)[] = ["--bg-primary", "--bg-secondary", "--bg-tertiary", "--bg-hover", "--bg-input"];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/** The lowest contrast `color` has against any of the theme's surfaces. */
function worstContrast(color: Rgb, colors: ThemeColors): number {
  const ratios = SURFACES.map((key) => contrast(toHex(color), colors[key]) ?? Infinity);
  return Math.min(...ratios);
}

/**
 * Muted text that reads at AA on every surface: the theme's own color when it does, or else the
 * nearest step from it toward the body text color that does.
 */
function readableMuted(colors: ThemeColors): string {
  const muted = parseHex(colors["--text-muted"]);
  const text = parseHex(colors["--text-primary"]);
  if (!muted || !text) return colors["--text-muted"];
  for (let step = 0; step <= 20; step++) {
    const candidate = mix(muted, text, step / 20);
    if (worstContrast(candidate, colors) >= AA) return toHex(candidate);
  }
  return colors["--text-primary"];
}

/**
 * The label on a solid fill (a primary or danger button): a near-black tinted with the fill, as
 * Liminal's accent buttons have, or white, whichever reads better on it.
 */
export function labelOn(fill: string): string | null {
  const rgb = parseHex(fill);
  if (!rgb) return null;
  const dark = toHex(mix(BLACK, rgb, 0.12));
  return (contrast(dark, fill) ?? 0) >= (contrast("#ffffff", fill) ?? 0) ? dark : toHex(WHITE);
}

/**
 * Every variable a custom theme sets on <html>: its 14 values, with muted text lifted to AA when
 * it falls short, and the labels on accent and danger fills worked out from those fills.
 */
export function themeVariables(colors: ThemeColors): Record<string, string> {
  const vars: Record<string, string> = { ...colors, "--text-muted": readableMuted(colors) };
  const onAccent = labelOn(colors["--accent"]);
  const onDanger = labelOn(colors["--danger"]);
  if (onAccent) vars["--on-accent"] = onAccent;
  if (onDanger) vars["--on-danger"] = onDanger;
  return vars;
}

/** Everything applyTheme may set, so switching back to Liminal clears it all. */
const APPLIED_KEYS = [...THEME_KEYS, "--on-accent", "--on-danger"];

/**
 * Sets a custom theme's variables on <html> (themeVariables), or clears them to fall back to the
 * stylesheet (Liminal, the only preset). Every other token (soft and line tints, hover modifiers,
 * radii) derives from these in src/styles/base.css.
 */
function applyTheme({ activeTheme, customThemes }: { activeTheme: ActiveTheme; customThemes: CustomTheme[] }) {
  const root = document.documentElement;
  const colors = activeTheme.type === "custom" ? customThemes.find((t) => t.id === activeTheme.id)?.colors : undefined;
  const vars = colors ? themeVariables(colors) : {};
  for (const key of APPLIED_KEYS) {
    if (vars[key]) root.style.setProperty(key, vars[key]);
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
