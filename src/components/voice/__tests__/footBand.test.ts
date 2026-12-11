import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * The window's foot is one band: the sidebar's voice panel, the composer and the rail's settings
 * share the composer shell's one-line height (--composer-height, base.css), so the panel's top
 * hairline is level with the shell's top edge and their contents sit on one centre line.
 */
const read = (path: string) => readFileSync(resolve(__dirname, path), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
const base = read("../../../styles/base.css");
const composer = read("../../chat/styles/chat-editing.css");
const panel = read("../styles/voice-sidebar.css");
const rail = read("../../sidebar/styles/sidebar-server.css");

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

  it("puts the voice panel on the shell's band, ending the composer's bottom gap above the edge", () => {
    const shellGap = rule(composer, ".composer").padding.split(/\s+/)[2];
    expect(shellGap).toBe("var(--space-4)");
    const voice = rule(panel, ".voice-panel");
    expect(voice.height).toBe(`calc(var(--composer-height) + ${shellGap})`);
    expect(voice.padding.split(/\s+/)[0]).toBe("0");
    expect(voice.padding.split(/\s+/)[2]).toBe(shellGap);
    // The hairline is drawn inside, so it takes no row from the band.
    expect(voice["border-top"]).toBeUndefined();
    expect(voice["box-shadow"]).toBe("inset 0 1px 0 var(--border)");
  });

  it("puts the rail's settings on the same centre line", () => {
    const column = '.rail:is([data-rail="left"], [data-rail="right"])';
    expect(rule(rail, column)["padding-bottom"]).toBe("var(--space-4)");
    expect(rule(rail, `${column} .rail-foot`)).toMatchObject({ height: "var(--composer-height)", "justify-content": "center" });
  });
});
