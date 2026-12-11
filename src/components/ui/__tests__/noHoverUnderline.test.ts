import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "../../..");

function stylesheets(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return stylesheets(path);
    return name.endsWith(".css") ? [path] : [];
  });
}

// Names, room names and other controls don't underline on hover; only real links (an <a> in a
// message, an embed or the base link style) and formatting the author asked for do.
const LINKS = /(^|[\s,>])a([.:[\s]|$)|\ba\.|\.msg-body a|\.embed-description a|:where\(a\)|\.md-underline|formatting/;

describe("hover underlines", () => {
  it("are only on links", () => {
    const offenders: string[] = [];
    for (const path of stylesheets(SRC)) {
      const css = readFileSync(path, "utf8");
      for (const m of css.matchAll(/([^{}]+)\{[^}]*text-decoration:\s*underline[^}]*\}/g)) {
        const selector = m[1].replace(/\/\*[\s\S]*?\*\//g, "").trim();
        if (!selector.includes(":hover")) continue;
        if (LINKS.test(selector)) continue;
        offenders.push(`${relative(SRC, path).replace(/\\/g, "/")}: ${selector}`);
      }
    }
    // Both are links by role: "Open original" is an <a>, and the editor's hints read as links.
    expect(offenders.sort()).toEqual([
      "components/chat/styles/chat-editing.css: .msg-editor-hint button:hover",
      "components/chat/styles/image-viewer.css: .image-viewer-original:hover",
    ]);
  });
});
