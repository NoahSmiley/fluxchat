import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { FIXED_HUES, LIMINAL_THEME, THEME_KEYS, contrast, labelOn, themeVariables, type ThemeColors } from "@/lib/themes.js";

/** The first :root block of base.css, as { "--name": "value" }. */
function rootTokens(): Record<string, string> {
  const css = readFileSync(resolve(__dirname, "../../styles/base.css"), "utf8");
  const block = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));
  return Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

const SURFACES = ["--bg-primary", "--bg-secondary", "--bg-tertiary", "--bg-hover", "--bg-input"] as const;

/** A light custom theme, as someone might make one: its muted text is 4.0:1 on white. */
const PAPER: ThemeColors = {
  "--bg-primary": "#ffffff", "--bg-secondary": "#f6f6f7", "--bg-tertiary": "#ffffff", "--bg-hover": "#efeff1",
  "--bg-input": "#f3f3f5", "--border": "#e3e3e7", "--text-primary": "#16171a", "--text-secondary": "#55585f",
  "--text-muted": "#7c7f87", "--accent": "#0e7490", "--accent-hover": "#155e75", "--danger": "#d1343a",
  "--radius": "10px", "--radius-lg": "14px",
};

describe("themes", () => {
  it("keeps the design doc's palette table equal to what ships", () => {
    const doc = readFileSync(resolve(__dirname, "../../../docs/DESIGN.md"), "utf8");
    const table = Object.fromEntries([...doc.matchAll(/^\| `(--[a-z0-9-]+)` \| `([^`]+)` \|/gm)].map((m) => [m[1], m[2]]));
    for (const key of THEME_KEYS) expect(table[key], key).toBe(LIMINAL_THEME.colors[key]);
  });

  it("keeps the Liminal preset equal to the stylesheet's defaults", () => {
    const tokens = rootTokens();
    for (const key of THEME_KEYS) expect(tokens[key], key).toBe(LIMINAL_THEME.colors[key]);
    for (const [key, value] of Object.entries(FIXED_HUES)) expect(tokens[key], key).toBe(value);
  });

  it("gives Liminal muted text that passes AA on every surface, still below secondary text", () => {
    const c = LIMINAL_THEME.colors;
    for (const surface of SURFACES) {
      expect(contrast(c["--text-muted"], c[surface]), surface).toBeGreaterThanOrEqual(4.5);
      expect(contrast(c["--text-secondary"], c[surface])! - contrast(c["--text-muted"], c[surface])!, surface).toBeGreaterThan(2);
    }
  });

  it("puts labels on Liminal's accent and danger fills that pass AA", () => {
    const tokens = rootTokens();
    expect(contrast(tokens["--on-accent"], tokens["--accent"])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(tokens["--on-danger"], tokens["--danger"])).toBeGreaterThanOrEqual(4.5);
  });

  it("lifts a custom theme's muted text to AA on its surfaces, and leaves it when it already passes", () => {
    const vars = themeVariables(PAPER);
    for (const surface of SURFACES) expect(contrast(vars["--text-muted"], PAPER[surface]), surface).toBeGreaterThanOrEqual(4.5);
    expect(contrast(vars["--text-muted"], PAPER["--bg-primary"])).toBeLessThan(contrast(PAPER["--text-secondary"], PAPER["--bg-primary"])!);
    expect(themeVariables(LIMINAL_THEME.colors)["--text-muted"]).toBe(LIMINAL_THEME.colors["--text-muted"]);
  });

  it("picks the label that reads better on a fill", () => {
    expect(labelOn("#f2555a")).toBe("#1d0a0b");
    expect(labelOn("#d1343a")).toBe("#ffffff");
    expect(labelOn("#0e7490")).toBe("#ffffff");
    for (const fill of ["#f2555a", "#d1343a", "#0e7490", "#22d3ee", "#7c3aed", "#facc15"]) {
      expect(contrast(labelOn(fill)!, fill), fill).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("sets labels for a custom theme's own fills", () => {
    const vars = themeVariables(PAPER);
    expect(contrast(vars["--on-accent"], PAPER["--accent"])).toBeGreaterThanOrEqual(4.5);
    expect(contrast(vars["--on-danger"], PAPER["--danger"])).toBeGreaterThanOrEqual(4.5);
  });

  it("moves the mention color and the presence dots onto a light theme's grounds", () => {
    const vars = themeVariables(PAPER);
    // As shipped they read 2.3 to 1.8:1 on white.
    expect(contrast(FIXED_HUES["--mention"], PAPER["--bg-primary"])).toBeLessThan(3);
    expect(contrast(FIXED_HUES["--status-idle"], PAPER["--bg-primary"])).toBeLessThan(2);
    for (const surface of SURFACES) {
      expect(contrast(vars["--mention"], PAPER[surface]), `mention on ${surface}`).toBeGreaterThanOrEqual(4.5);
      for (const dot of ["--status-online", "--status-idle", "--status-dnd"]) {
        expect(contrast(vars[dot], PAPER[surface]), `${dot} on ${surface}`).toBeGreaterThanOrEqual(3);
      }
    }
    expect(contrast(vars["--on-mention"], vars["--mention"])).toBeGreaterThanOrEqual(4.5);
  });

  it("leaves the fixed hues alone on a dark theme where they already read", () => {
    const vars = themeVariables(LIMINAL_THEME.colors);
    for (const [key, value] of Object.entries(FIXED_HUES)) expect(vars[key], key).toBe(value);
    expect(vars["--status-dnd"]).toBe(LIMINAL_THEME.colors["--danger"]);
  });
});
