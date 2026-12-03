import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";
import { LIMINAL_THEME, THEME_KEYS } from "@/lib/themes.js";

/** The first :root block of base.css, as { "--name": "value" }. */
function rootTokens(): Record<string, string> {
  const css = readFileSync(resolve(__dirname, "../../styles/base.css"), "utf8");
  const block = css.slice(css.indexOf(":root {"), css.indexOf("\n}", css.indexOf(":root {")));
  return Object.fromEntries([...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
}

describe("themes", () => {
  it("keeps the Liminal preset equal to the stylesheet's defaults", () => {
    const tokens = rootTokens();
    for (const key of THEME_KEYS) expect(tokens[key], key).toBe(LIMINAL_THEME.colors[key]);
  });

  it("defines every spec layer and no ad hoc z-index tokens", () => {
    const layers = Object.keys(rootTokens()).filter((k) => k.startsWith("--z-"));
    expect(layers).toEqual(["--z-sticky", "--z-rail", "--z-dropdown", "--z-popover", "--z-modal", "--z-toast", "--z-tooltip"]);
  });
});
