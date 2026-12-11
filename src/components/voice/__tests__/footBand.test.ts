import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * The window's foot is one band: the sidebar's voice panel, the composer and the rail's settings
 * share the composer shell's one-line height (--composer-height, base.css): the panel is a box of
 * that height with the shell's top and bottom, and their contents sit on one centre line.
 */
const read = (path: string) => readFileSync(resolve(__dirname, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const base = read("../../../styles/base.css");
const composer = read("../../chat/styles/chat-editing.css");
const panel = read("../styles/voice-sidebar.css");
const rail = read("../../sidebar/styles/sidebar-server.css");
const rooms = read("../styles/voice-rooms.css");

/** One rule's declarations, by its exact selector list. */
function rule(css: string, selector: string): Record<string, string> {
  const found = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].find(([, sel]) => sel.trim() === selector);
  if (!found) throw new Error(`no rule for ${selector}`);
  return Object.fromEntries(found[2].split(";").map((d) => d.split(":").map((s) => s.trim())).filter(([k, v]) => k && v));
}

/** A :root token's value as written. */
function token(name: string): string {
  const value = new RegExp(`${name}:\\s*([^;]+);`).exec(base)?.[1];
  if (!value) throw new Error(`no token ${name}`);
  return value.trim();
}
const px = (name: string) => Number(/^(\d+)px$/.exec(token(name))?.[1]);

describe("the window's foot band", () => {
  it("is the composer shell's one line: 22px of text, 12px above and below, and its hairlines", () => {
    expect(token("--composer-height")).toBe("calc(var(--leading-lg) + 2 * var(--space-3) + 2px)");
    expect(px("--leading-lg") + 2 * px("--space-3") + 2).toBe(48);
  });

  it("sets the composer shell's height", () => {
    expect(rule(composer, ".composer-shell")["min-height"]).toBe("var(--composer-height)");
  });

  it("makes the voice panel a box the shell's height, with the composer's bottom gap below it", () => {
    const shell = rule(composer, ".composer-shell");
    const shellGap = rule(composer, ".composer").padding.split(/\s+/)[2];
    expect(shellGap).toBe("var(--space-4)");
    const box = rule(panel, ".voice-panel");
    expect(box.height).toBe("var(--composer-height)");
    // The shell's hairline and corners; no hairline across the sidebar above it.
    expect(box.border).toBe(shell.border);
    expect(box["border-radius"]).toBe(shell["border-radius"]);
    expect(box["box-shadow"]).toBeUndefined();
    expect(box["align-items"]).toBe("center");
    // The band it sits in: the gap below, and the room cards' inset (voice-rooms.css) at its sides.
    const band = rule(panel, ".voice-panel-band");
    const [bandTop, bandSides, bandBottom] = band.padding.split(/\s+/);
    expect(bandTop).toBe("0");
    expect(bandBottom).toBe(shellGap);
    expect(rule(rooms, ".room").margin.split(/\s+/)[1]).toBe(bandSides);
  });

  it("puts the rail's settings on the same centre line", () => {
    const column = '.rail:is([data-rail="left"], [data-rail="right"])';
    expect(rule(rail, column)["padding-bottom"]).toBe("var(--space-4)");
    expect(rule(rail, `${column} .rail-foot`)).toMatchObject({ height: "var(--composer-height)", "justify-content": "center" });
  });
});
