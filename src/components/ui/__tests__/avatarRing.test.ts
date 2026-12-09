import { describe, it, expect } from "vitest";
import { readFileSync } from "fs";
import { resolve } from "path";

/**
 * The speaking ring (Avatar.css): around the face, outside its circle, and on or off at once.
 * avatarLevel.ts writes its opacity once per change; whatever the CSS does with that is what shows.
 */
const css = readFileSync(resolve(__dirname, "../Avatar.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** Every rule's selector list with its declarations (rules inside @media included). */
const rules = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim(), body }));
const ringRules = rules.filter((r) => r.selector.includes(".ui-avatar-ring"));
const ring = rules.find((r) => r.selector === ".ui-avatar-ring")!;

describe("the speaking ring", () => {
  it("has no fade: nothing transitions or animates it, under reduced motion either", () => {
    expect(ringRules.length).toBeGreaterThan(0);
    for (const rule of ringRules) expect(rule.body).not.toMatch(/transition|animation/);
  });

  it("sits around the face, outside its circle, with a gap between them", () => {
    // Out past the face by the gap and the ring's width, and drawn as a border on that larger circle.
    expect(ring.body).toMatch(/inset:\s*calc\(-1 \* \(var\(--ring-gap\) \+ var\(--ring-w, 2px\)\)\)/);
    expect(ring.body).toMatch(/border:\s*var\(--ring-w, 2px\) solid var\(--speaking\)/);
    // Not painted inward over the edge of the face.
    expect(ring.body).not.toMatch(/inset\s+0\s+0\s+0|box-shadow/);
    const avatar = rules.find((r) => r.selector === ".ui-avatar")!;
    expect(avatar.body).toMatch(/--ring-gap:\s*clamp\(/);
  });
});
