import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * The composer's caret in the macOS app (chat-editing.css): WebKit fades a focused field's caret
 * with a rendering update every frame, so the field sits in a layer of its own there and those
 * updates repaint only it. Never on Windows, where Chromium would draw its text without ClearType.
 */
const css = readFileSync(resolve(__dirname, "../styles/chat-editing.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every rule's selector list with its declarations. */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));

describe("the composer's own layer", () => {
  it("puts the field in a layer of its own in the macOS app", () => {
    const rule = rules.find((r) => r.selector === '[data-platform="mac"] .composer-field-wrap');
    expect(rule?.body).toMatch(/will-change:\s*transform/);
  });

  it("never does on other platforms", () => {
    const layered = rules.filter((r) => /will-change|translateZ|translate3d/.test(r.body) && /composer/.test(r.selector));
    expect(layered.map((r) => r.selector)).toEqual(['[data-platform="mac"] .composer-field-wrap']);
  });
});
