import { describe, it, expect } from "vitest";
import { toggleMark } from "@/components/chat/formatting/composerShortcuts.js";

/** The text with the selection drawn in as [ and ]. */
const shown = ({ text, start, end }: { text: string; start: number; end: number }) => `${text.slice(0, start)}[${text.slice(start, end)}]${text.slice(end)}`;
const toggle = (marked: string, mark: string) => {
  const start = marked.indexOf("[");
  const end = marked.indexOf("]") - 1;
  return shown(toggleMark(marked.replace("[", "").replace("]", ""), start, end, mark));
};

describe("toggleMark", () => {
  it("puts the selection between a pair of marks, and keeps it selected", () => {
    expect(toggle("make [this] bold", "**")).toBe("make **[this]** bold");
    expect(toggle("make [this] lean", "*")).toBe("make *[this]* lean");
    expect(toggle("make [this] under", "__")).toBe("make __[this]__ under");
  });

  it("takes the marks away again, whether they sit outside the selection or at its ends", () => {
    expect(toggle("make **[this]** bold", "**")).toBe("make [this] bold");
    expect(toggle("make [**this**] bold", "**")).toBe("make [this] bold");
    expect(toggle("make __[this]__ under", "__")).toBe("make [this] under");
  });

  it("tells bold from italics: *** is both", () => {
    expect(toggle("**[b]**", "*")).toBe("***[b]***");
    expect(toggle("***[b]***", "*")).toBe("**[b]**");
    expect(toggle("***[b]***", "**")).toBe("*[b]*");
    expect(toggle("*[b]*", "**")).toBe("***[b]***");
  });

  it("puts a pair at the caret, and takes an empty pair away", () => {
    expect(toggle("say []", "**")).toBe("say **[]**");
    expect(toggle("say **[]**", "**")).toBe("say []");
  });
});
