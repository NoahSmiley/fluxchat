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

/**
 * The hues that aren't theme variables, as the stylesheet defines them (src/styles/base.css; keep
 * them equal): mentions of you, and presence. A custom theme gets them adjusted to its surfaces.
 */
export const FIXED_HUES = {
  "--mention": "#60a5fa",
  "--status-online": "#3ecf8e",
  "--status-idle": "#f5b544",
};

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

function ratio(a: Rgb, b: Rgb): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (hi + 0.05) / (lo + 0.05);
}

/** The WCAG contrast ratio of two #rrggbb colors, 1 to 21; null if either isn't one. */
export function contrast(a: string, b: string): number | null {
  const x = parseHex(a);
  const y = parseHex(b);
  return x && y ? ratio(x, y) : null;
}

/** WCAG AA: 4.5:1 for text, 3:1 for marks such as status dots (1.4.11). */
const AA_TEXT = 4.5;
const AA_MARK = 3;
/** The surfaces text sits on: the page, sidebars, raised layers, hovered rows on them, fields. */
const SURFACES: (keyof ThemeColors)[] = ["--bg-primary", "--bg-secondary", "--bg-tertiary", "--bg-hover", "--bg-input"];
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

/**
 * `color` when `reads` holds for it, or else the nearest step from it toward `toward` (the
 * theme's body text) for which it does: darker on a light theme, lighter on a dark one.
 */
function nearestReadable(color: string, toward: string, reads: (c: Rgb) => boolean): string {
  const from = parseHex(color);
  const to = parseHex(toward);
  if (!from || !to) return color;
  for (let step = 0; step <= 20; step++) {
    const candidate = mix(from, to, step / 20);
    if (reads(candidate)) return step === 0 ? color : toHex(candidate);
  }
  return toward;
}

/**
 * The label on a solid fill (a primary or danger button): a near-black tinted with the fill, as
 * Liminal's accent buttons have, or white, whichever reads better on it.
 */
export function labelOn(fill: string): string | null {
  const rgb = parseHex(fill);
  if (!rgb) return null;
  const dark = mix(BLACK, rgb, 0.12);
  return ratio(dark, rgb) >= ratio(WHITE, rgb) ? toHex(dark) : toHex(WHITE);
}

/**
 * Every variable a custom theme sets on <html>: its 14 values, then what the stylesheet can't work
 * out for it. Muted text is lifted to AA on its surfaces when it falls short; the mention color
 * and the presence dots, fixed hues made for dark grounds, are moved toward its text color until
 * they read on its surfaces (the mention as text, also on its own tint; the dots at 3:1); and the
 * labels on accent, danger and mention fills are whichever of a tinted near-black or white reads
 * better.
 */
export function themeVariables(colors: ThemeColors): Record<string, string> {
  const text = colors["--text-primary"];
  const surfaces = SURFACES.map((key) => parseHex(colors[key])).filter((s): s is Rgb => s !== null);
  const on = (min: number) => (c: Rgb) => surfaces.every((s) => ratio(c, s) >= min);
  // A mention pill in a message sits on its own tint: about a quarter strength inside a mention row.
  const page = parseHex(colors["--bg-primary"]);
  const mentionReads = (c: Rgb) => on(AA_TEXT)(c) && (!page || ratio(c, mix(page, c, 0.28)) >= AA_TEXT);

  const mention = nearestReadable(FIXED_HUES["--mention"], text, mentionReads);
  const vars: Record<string, string> = {
    ...colors,
    "--text-muted": nearestReadable(colors["--text-muted"], text, on(AA_TEXT)),
    "--mention": mention,
    "--status-online": nearestReadable(FIXED_HUES["--status-online"], text, on(AA_MARK)),
    "--status-idle": nearestReadable(FIXED_HUES["--status-idle"], text, on(AA_MARK)),
    "--status-dnd": nearestReadable(colors["--danger"], text, on(AA_MARK)),
  };
  for (const [key, fill] of [["--on-accent", colors["--accent"]], ["--on-danger", colors["--danger"]], ["--on-mention", mention]]) {
    const label = labelOn(fill);
    if (label) vars[key] = label;
  }
  return vars;
}

/** Everything applyTheme may set, so switching back to Liminal clears it all. */
const APPLIED_KEYS = [
  ...THEME_KEYS, ...Object.keys(FIXED_HUES), "--status-dnd", "--on-accent", "--on-danger", "--on-mention",
];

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
