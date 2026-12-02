import { useUIStore } from "@/stores/ui.js";
import { resolveThemeColors, THEME_KEYS, type ActiveTheme, type CustomTheme } from "@/lib/themes.js";

const MODIFIER_ALPHAS = { "--bg-modifier-hover": 0.06, "--bg-modifier-active": 0.1 };

function hexToRgba(hex: string, alpha: number): string {
  const h = hex.replace("#", "");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h.substring(i, i + 2), 16));
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function applyTheme({ activeTheme, customThemes }: { activeTheme: ActiveTheme; customThemes: CustomTheme[] }) {
  const root = document.documentElement;
  root.dataset.theme = activeTheme.type === "preset" ? activeTheme.id : "custom";

  const colors = resolveThemeColors(activeTheme, customThemes);
  for (const key of THEME_KEYS) {
    if (colors) root.style.setProperty(key, colors[key]);
    else root.style.removeProperty(key);
  }
  for (const [key, alpha] of Object.entries(MODIFIER_ALPHAS)) {
    if (colors) root.style.setProperty(key, hexToRgba(colors["--accent"], alpha));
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
