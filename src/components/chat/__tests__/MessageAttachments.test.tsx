import { describe, it, expect } from "vitest";
import type { Attachment } from "@/types/shared.js";
import { MessageAttachments } from "@/components/chat/MessageAttachments.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const photo = (id: string, width?: number, height?: number): Attachment => ({ id, filename: `${id}.jpg`, contentType: "image/jpeg", size: 1000, width, height });
const pdf: Attachment = { id: "notes", filename: "notes.pdf", contentType: "application/pdf", size: 1000 };

describe("MessageAttachments", () => {
  it("keeps a lone photo's box from its known size, before it loads", () => {
    render(<MessageAttachments attachments={[photo("a", 1600, 1200)]} />);
    const image = container.querySelector<HTMLElement>(".msg-image")!;
    // Up to 420 x 320, at its shape.
    expect([image.style.width, image.style.aspectRatio]).toEqual(["420px", "420 / 315"]);
    expect(container.querySelectorAll(".msg-gallery")).toHaveLength(0);
  });

  it("shows a lone photo of unknown size at its own size once it loads", () => {
    render(<MessageAttachments attachments={[photo("b")]} />);
    expect(container.querySelector(".msg-image")!.hasAttribute("style")).toBe(false);
  });

  it("puts two to four photos in one gallery, more in another under it, and files after them", () => {
    render(<MessageAttachments attachments={[pdf, ...["1", "2", "3", "4", "5", "6"].map((id) => photo(id, 800, 600))]} />);
    const galleries = [...container.querySelectorAll<HTMLElement>(".msg-gallery")];
    expect(galleries.map((g) => g.querySelectorAll(".msg-gallery-cell").length)).toEqual([4, 2]);
    expect([galleries[0].style.width, galleries[0].style.aspectRatio]).toEqual(["400px", "400 / 300"]);
    // Two side by side, each the gallery's full height.
    expect([...galleries[1].querySelectorAll<HTMLElement>(".msg-gallery-cell")].map((c) => c.style.gridArea)).toEqual(["1 / 1 / 3 / 2", "1 / 2 / 3 / 3"]);
    const order = [...container.querySelector(".msg-attachments")!.children].map((el) => el.className);
    expect(order).toEqual(["msg-gallery", "msg-gallery", "msg-file"]);
  });

  it("lays three photos out as one tall and two stacked", () => {
    render(<MessageAttachments attachments={["1", "2", "3"].map((id) => photo(id))} />);
    const cells = [...container.querySelectorAll<HTMLElement>(".msg-gallery-cell")].map((c) => c.style.gridArea);
    expect(cells).toEqual(["1 / 1 / 3 / 2", "1 / 2 / 2 / 3", "2 / 2 / 3 / 3"]);
  });
});
