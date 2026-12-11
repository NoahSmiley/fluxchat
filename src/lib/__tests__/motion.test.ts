import { describe, expect, it } from "vitest";
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative, resolve } from "path";
import { DURATION, EASE_ENTER, EASE_EXIT, EXIT_RATIO, exitMs, ICON_TURN, POP_IN, REDUCED_MS, SCALE, TRAVEL } from "../motion.js";
import { GLIDE_MS, HANDOFF, MOVE_EASING } from "../glide.js";

/**
 * The motion language's numbers (docs/MOTION.md) are one set: src/lib/motion.ts for script and
 * for the iPhone app to mirror, the stylesheet's tokens for CSS. These keep the two the same, and
 * keep content from simply fading anywhere the desktop app animates it.
 */

const SRC = resolve(__dirname, "../..");
const base = readFileSync(join(SRC, "styles/base.css"), "utf8");
/** The :root block's tokens, before the reduced-motion block. */
const rootBlock = base.slice(base.indexOf(":root {"), base.indexOf("/* ── Motion primitives"));
const reducedBlock = base.slice(base.indexOf("@media (prefers-reduced-motion: reduce)"));
const token = (block: string, name: string) => new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1].trim();

describe("the motion tokens", () => {
  it("are the rules' timings: arriving 200ms (small 150, big panels 260), leaving 70% of that on its own curve", () => {
    expect(DURATION).toEqual({ small: 150, enter: 200, move: 240, panel: 260 });
    expect(EASE_ENTER).toBe("cubic-bezier(0.2, 0.8, 0.2, 1)");
    expect(EASE_EXIT).toBe("cubic-bezier(0.4, 0, 1, 1)");
    expect(EXIT_RATIO).toBe(0.7);
    expect([exitMs(DURATION.small), exitMs(DURATION.enter), exitMs(DURATION.panel)]).toEqual([105, 140, 182]);
  });

  it("are the rules' distances and scales", () => {
    expect(TRAVEL).toEqual({ anchor: 6, list: 12, dialog: 14, tab: 32 });
    expect(SCALE).toEqual({ anchor: 0.97, sheet: 0.98, pop: 0.6, popPeak: 1.05 });
    expect(ICON_TURN).toBe(90);
  });

  it("are the stylesheet's tokens", () => {
    expect(token(rootBlock, "--ease-out")).toBe(EASE_ENTER);
    expect(token(rootBlock, "--ease-in")).toBe(EASE_EXIT);
    expect(token(rootBlock, "--dur-2")).toBe(`${DURATION.small}ms`);
    expect(token(rootBlock, "--dur-3")).toBe(`${DURATION.enter}ms`);
    expect(token(rootBlock, "--dur-move")).toBe(`${DURATION.move}ms`);
    expect(token(rootBlock, "--dur-panel")).toBe(`${DURATION.panel}ms`);
    for (const exit of ["--dur-1-exit", "--dur-2-exit", "--dur-3-exit", "--dur-panel-exit"]) {
      expect(token(rootBlock, exit)).toMatch(new RegExp(`\\* ${EXIT_RATIO}\\)$`));
    }
    expect(token(rootBlock, "--travel-sm")).toBe(`calc(${TRAVEL.anchor}px * var(--motion))`);
    expect(token(rootBlock, "--travel-md")).toBe(`calc(${TRAVEL.list}px * var(--motion))`);
    expect(token(rootBlock, "--travel-lg")).toBe(`calc(${TRAVEL.dialog}px * var(--motion))`);
    expect(token(rootBlock, "--travel-tab")).toBe(`calc(${TRAVEL.tab}px * var(--motion))`);
    expect(token(rootBlock, "--pop-scale")).toBe(`calc(1 - ${(1 - SCALE.anchor).toFixed(2)} * var(--motion))`);
    expect(token(rootBlock, "--sheet-scale")).toBe(`calc(1 - ${(1 - SCALE.sheet).toFixed(2)} * var(--motion))`);
    expect(token(rootBlock, "--badge-from")).toBe(`calc(1 - ${(1 - SCALE.pop).toFixed(1)} * var(--motion))`);
    expect(token(rootBlock, "--badge-peak")).toBe(`calc(1 + ${(SCALE.popPeak - 1).toFixed(2)} * var(--motion))`);
    expect(token(rootBlock, "--turn")).toBe(`calc(${ICON_TURN}deg * var(--motion))`);
  });

  it("under reduced motion: nothing travels, and what's tokenized is a one-frame crossfade", () => {
    expect(token(reducedBlock, "--motion")).toBe("0");
    for (const dur of ["--dur-2", "--dur-3", "--dur-move", "--dur-panel", "--dur-4"]) {
      expect(token(reducedBlock, dur)).toBe(`${REDUCED_MS}ms`);
    }
  });

  it("time the sidebar's glide; the voice panel's handoff with the call keeps its own", () => {
    expect([GLIDE_MS, MOVE_EASING]).toEqual([DURATION.enter, EASE_ENTER]);
    expect(HANDOFF).toEqual({ duration: 240, easing: "cubic-bezier(0.2, 0, 0, 1)" });
  });

  it("pop like the stylesheet's ui-pop-in: 0.6, past 1.05 at 65%, settling at 1", () => {
    expect(POP_IN.map((f) => f.scale).filter(Boolean)).toEqual(["0.6", "1.05", "1"]);
    expect(POP_IN.find((f) => f.scale === "1.05")?.offset).toBe(0.65);
    expect(base).toMatch(/@keyframes ui-pop-in \{[^}]*scale\(var\(--badge-from\)\)[\s\S]*?65% \{ transform: scale\(var\(--badge-peak\)\); \}/);
  });
});

/** Every stylesheet in src, but the call view's (src/components/voice/, which moves on its own). */
function stylesheets(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return relative(SRC, path).replace(/\\/g, "/") === "components/voice" ? [] : stylesheets(path);
    return path.endsWith(".css") ? [path] : [];
  });
}

describe("nothing in the desktop app just fades (docs/MOTION.md, rule 1)", () => {
  it("only scrims use the fade keyframes", () => {
    const fades: string[] = [];
    for (const path of stylesheets(SRC)) {
      const css = readFileSync(path, "utf8");
      for (const match of css.matchAll(/([^{}]+)\{[^}]*animation:\s*ui-fade-(?:in|out)\b/g)) fades.push(`${relative(SRC, path).replace(/\\/g, "/")}: ${match[1].trim()}`);
    }
    expect(fades).toEqual([
      'components/ui/Dialog.css: .ui-dialog-scrim',
      'components/ui/Dialog.css: .ui-dialog-scrim[data-state="closed"]',
    ]);
  });

  it("the enter and exit keyframes travel, opacity only riding along", () => {
    expect(base).toMatch(/@keyframes ui-in \{\s*from \{ opacity: 0; transform: translate3d\(var\(--ui-x, 0px\), var\(--ui-y, 0px\), 0\) scale\(var\(--ui-scale, 1\)\); \}\s*40% \{ opacity: 1; \}/);
    expect(base).toMatch(/@keyframes ui-out \{\s*50% \{ opacity: 1; \}\s*to \{ opacity: 0; transform: translate3d/);
  });
});
