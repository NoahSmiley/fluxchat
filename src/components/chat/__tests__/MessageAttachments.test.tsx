import { describe, it, expect } from "vitest";
import type { Attachment } from "@/types/shared.js";
import { MessageAttachments, photoSrcSet } from "@/components/chat/MessageAttachments.js";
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

describe("photos at the size they are shown", () => {
  const img = (selector: string) => container.querySelector<HTMLImageElement>(`${selector} img`)!;
  const widths = (srcset: string | null) => srcset?.split(", ").map((c) => c.split(" ")[0].replace(/^.*\?w=/, ""));

  it("offers a lone photo's scaled copies for its box; src stays the file itself", () => {
    render(<MessageAttachments attachments={[photo("a", 1600, 1200)]} />);
    const image = img(".msg-image");
    // The viewer, Open image and Save image take the file as uploaded.
    expect(image.getAttribute("src")).toBe("/api/files/a/a.jpg");
    expect(image.getAttribute("sizes")).toBe("420px");
    expect(widths(image.getAttribute("srcset"))).toEqual(["64", "160", "320", "480", "640", "840", "1280"]);
    expect(image.getAttribute("srcset")).toContain("/api/files/a/a.jpg?w=840 840w");
  });

  it("asks for what covers each gallery cell, and nothing wider than the photo", () => {
    render(<MessageAttachments attachments={["1", "2"].map((id) => photo(id, 800, 600))} />);
    const cell = img(".msg-gallery-cell");
    // Two side by side: 200 x 300 each, so a 4:3 photo is drawn 400 wide and cropped.
    expect(cell.getAttribute("sizes")).toBe("400px");
    // 840 would be the photo itself: offered as its own 800.
    expect(cell.getAttribute("srcset")!.endsWith("/api/files/1/1.jpg?w=840 800w")).toBe(true);
  });

  it("sizes a search result's thumbnails as they are drawn", () => {
    render(<MessageAttachments attachments={[photo("t", 400, 300)]} compact />);
    // A 64px square covered by a 4:3 photo: 85 wide.
    expect(img(".msg-thumb").getAttribute("sizes")).toBe("85px");
  });

  it("leaves GIFs and images the server doesn't scale as they are", () => {
    for (const contentType of ["image/gif", "image/heic"]) {
      expect(photoSrcSet("/api/files/g/g", { contentType, width: 480 })).toBeUndefined();
    }
    render(<MessageAttachments attachments={[{ id: "g", filename: "party.gif", contentType: "image/gif", size: 1, width: 480, height: 270 }]} />);
    const gif = img(".msg-image");
    expect(gif.getAttribute("src")).toBe("/api/files/g/party.gif");
    expect(gif.hasAttribute("srcset")).toBe(false);
    expect(gif.hasAttribute("sizes")).toBe(false);
  });
});
