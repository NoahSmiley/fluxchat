import { describe, it, expect } from "vitest";
import { getDivPlainText, getCharOffset } from "@/lib/contentEditable.js";

// Offsets count characters of the plain text (an emoji <img> is its alt text, a <br> is "\n").

describe("getDivPlainText", () => {
  it("reads text, nested elements and emoji images (their alt text)", () => {
    const div = document.createElement("div");
    const span = document.createElement("span");
    span.textContent = "nested";
    const img = document.createElement("img");
    img.alt = "\u{1F600}";
    div.append("Hello ", img, " ", span);
    expect(getDivPlainText(div)).toBe("Hello \u{1F600} nested");
  });
});

describe("getCharOffset", () => {
  it("counts img elements as their alt text, so offsets index the plain text", () => {
    const div = document.createElement("div");
    const text1 = document.createTextNode("Hi");
    const img = document.createElement("img");
    img.alt = "\u{1F600}";
    const text2 = document.createTextNode("there");
    div.appendChild(text1);
    div.appendChild(img);
    div.appendChild(text2);
    document.body.appendChild(div);

    const range = document.createRange();
    range.setStart(text2, 1);

    // 2 (text1) + 2 (the emoji's UTF-16 length) + 1 (offset into text2)
    expect(getCharOffset(div, range)).toBe(5);
    expect(getDivPlainText(div).slice(0, 5)).toBe("Hi\u{1F600}t");
    document.body.removeChild(div);
  });

  it("counts a caret placed between elements by child index", () => {
    const div = document.createElement("div");
    div.append("ab", document.createElement("br"), "cd");
    document.body.appendChild(div);
    const range = document.createRange();
    range.setStart(div, 2); // before "cd"
    expect(getCharOffset(div, range)).toBe(3);
    document.body.removeChild(div);
  });
});

describe("line breaks", () => {
  it("reads <br> as a newline", () => {
    const div = document.createElement("div");
    div.append("one", document.createElement("br"), "two");
    expect(getDivPlainText(div)).toBe("one\ntwo");
  });

  it("ignores the trailing <br> that only holds the last line open", () => {
    const div = document.createElement("div");
    div.append("one", document.createElement("br"), document.createElement("br"));
    expect(getDivPlainText(div)).toBe("one\n");
    const lone = document.createElement("div");
    lone.append(document.createElement("br"));
    expect(getDivPlainText(lone)).toBe("");
  });

  it("starts a new line at a block after text (pasted paragraphs)", () => {
    const div = document.createElement("div");
    const block = document.createElement("div");
    block.textContent = "second";
    div.append("first", block);
    expect(getDivPlainText(div)).toBe("first\nsecond");
  });
});
