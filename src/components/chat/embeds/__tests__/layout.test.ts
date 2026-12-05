import { afterEach, describe, it, expect, vi } from "vitest";
import type { Embed, EmbedMedia } from "@/types/shared.js";
import {
  BARE_MEDIA, CARD_MEDIA, coverWidth, fieldRows, fit, footerTime, galleryAreas, galleryCell, imageSrc, layoutEmbed,
  linkify, mediaSrc, replacesLink, safeColor, safeHref, viewerSrc, type CardLayout,
} from "../layout.js";

const media = (id: string, width?: number, height?: number): EmbedMedia => ({ id, url: `https://cdn.example/${id}`, width, height });
const card = (embed: Embed) => {
  const layout = layoutEmbed(embed);
  expect(layout?.kind).toBe("card");
  return layout as CardLayout;
};

describe("fit", () => {
  it("scales down to fit, keeping the shape, and never up", () => {
    expect(fit(1200, 630, CARD_MEDIA)).toEqual({ width: 400, height: 210 });
    expect(fit(1080, 1350, CARD_MEDIA)).toEqual({ width: 240, height: 300 });
    expect(fit(120, 80, CARD_MEDIA)).toEqual({ width: 120, height: 80 });
    expect(fit(4000, 10, BARE_MEDIA)).toEqual({ width: 420, height: 1 });
  });

  it("fills the box at a fallback shape when the size is unknown", () => {
    expect(fit(undefined, undefined, BARE_MEDIA, { width: 16, height: 9 })).toEqual({ width: 420, height: 236 });
    expect(fit(0, 300, CARD_MEDIA)).toEqual({ width: 400, height: 300 });
  });
});

describe("layoutEmbed", () => {
  it("shows a link to an image as the image alone", () => {
    const layout = layoutEmbed({ url: "https://x.example/a.png", kind: "image", images: [media("i", 1600, 1000)] });
    expect(layout).toMatchObject({ kind: "image", size: { width: 420, height: 263 } });
    expect(replacesLink(layout!)).toBe(true);
  });

  it("shows GIFs and video files bare, with a 16:9 box when the size is unknown", () => {
    expect(layoutEmbed({ url: "https://tenor.com/view/x", kind: "gifv", video: media("v", 498, 280) }))
      .toMatchObject({ kind: "gifv", size: { width: 420, height: 236 } });
    expect(layoutEmbed({ url: "https://x.example/v.mp4", kind: "video", video: media("v") }))
      .toMatchObject({ kind: "video", size: { width: 420, height: 236 } });
  });

  it("puts a summary's image beside the text and a large card's under it", () => {
    const summary = card({ url: "https://x.example", kind: "link", title: "T", thumbnail: media("t", 400, 400) });
    expect(summary.thumbnail?.id).toBe("t");
    expect(summary.images).toEqual([]);
    const large = card({ url: "https://x.example", kind: "article", title: "T", images: [media("a", 1200, 630)] });
    expect(large.images.map((m) => m.id)).toEqual(["a"]);
    expect(large.thumbnail).toBeUndefined();
    expect(replacesLink(large)).toBe(false);
  });

  it("keeps at most four images for the grid", () => {
    const layout = card({ url: "https://x.com/a/status/1", kind: "rich", images: ["1", "2", "3", "4", "5"].map((id) => media(id, 10, 10)) });
    expect(layout.images).toHaveLength(4);
  });

  it("uses a video's still as the poster of its player, at the player's shape", () => {
    const layout = card({
      url: "https://youtu.be/dQw4w9WgXcQ",
      kind: "video",
      title: "A video",
      images: [media("still", 480, 360)],
      player: { kind: "youtube", src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1", width: 1280, height: 720 },
    });
    expect(layout.player).toMatchObject({ style: "frame", poster: { id: "still" }, size: { width: 400, height: 225 } });
    expect(layout.images).toEqual([]);
  });

  it("gives audio players a strip and keeps the cover beside the text", () => {
    const layout = card({
      url: "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT",
      kind: "rich",
      title: "Song",
      thumbnail: media("cover", 640, 640),
      player: { kind: "spotify", src: "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT", width: 456, height: 80 },
    });
    expect(layout.player).toMatchObject({ style: "strip", size: { width: 400, height: 80 } });
    expect(layout.thumbnail?.id).toBe("cover");
  });

  it("drops players off their provider's embed host, colors that aren't hex, and unsafe links", () => {
    const layout = card({
      url: "https://x.example",
      kind: "video",
      title: "T",
      titleUrl: "javascript:alert(1)",
      color: "red; background: url(x)",
      player: { kind: "youtube", src: "https://evil.example/embed/x", width: 16, height: 9 },
    });
    expect(layout.player).toBeUndefined();
    expect(layout.color).toBeUndefined();
    expect(layout.titleHref).toBe("https://x.example/");
    expect(layoutEmbed({ url: "javascript:alert(1)", kind: "link", title: "T" })).toBeNull();
  });

  it("shows nothing for an embed with nothing in it, or media the proxy never had", () => {
    expect(layoutEmbed({ url: "https://x.example", kind: "link" })).toBeNull();
    expect(layoutEmbed({ url: "https://x.example/a.png", kind: "image", images: [{ id: "", url: "https://x.example/a.png" }] })).toBeNull();
  });

  it("gives posts more lines of text than pages", () => {
    expect(card({ url: "https://x.example", kind: "rich", description: "d" }).descriptionLines).toBe(12);
    expect(card({ url: "https://x.example", kind: "link", description: "d" }).descriptionLines).toBe(4);
  });
});

describe("fields and grids", () => {
  it("puts up to three inline fields on a row; a full-width field takes its own", () => {
    const f = (name: string, inline = true) => ({ name, value: "v", inline });
    expect(fieldRows([f("a"), f("b"), f("c"), f("d"), f("e", false), f("g")]).map((row) => row.map((x) => x.name)))
      .toEqual([["a", "b", "c"], ["d"], ["e"], ["g"]]);
  });

  it("lays out two, three and four images", () => {
    expect(galleryAreas(2)).toHaveLength(2);
    expect(galleryAreas(3)[0]).toBe("1 / 1 / 3 / 2");
    expect(galleryAreas(4)).toHaveLength(4);
  });
});

describe("helpers", () => {
  it("serves media from the proxy", () => {
    expect(mediaSrc(media("abc123"))).toBe("/api/embed-media/abc123");
  });

  it("accepts only hex colors and web links", () => {
    expect(safeColor("#1DB954")).toBe("#1DB954");
    expect(safeColor("#123")).toBeUndefined();
    expect(safeHref("https://a.example/x")).toBe("https://a.example/x");
    expect(safeHref("data:text/html,hi")).toBeUndefined();
  });

  it("writes footer times like Discord", () => {
    const now = new Date(2026, 11, 3, 15, 0);
    expect(footerTime(new Date(2026, 11, 3, 9, 5).toISOString(), now, "en-US")).toBe("Today at 9:05 AM");
    expect(footerTime(new Date(2026, 11, 2, 21, 30).toISOString(), now, "en-US")).toBe("Yesterday at 9:30 PM");
    expect(footerTime(new Date(2022, 9, 26, 18, 45).toISOString(), now, "en-US")).toBe("10/26/22");
    expect(footerTime("not a date", now)).toBe("");
  });

  it("splits links out of descriptions", () => {
    expect(linkify("see https://a.example/x. ok")).toEqual([
      { text: "see " },
      { href: "https://a.example/x", text: "https://a.example/x" },
      { text: ". ok" },
    ]);
    expect(linkify("plain")).toEqual([{ text: "plain" }]);
  });
});

describe("image sizes", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the proxy for the width shown, in device pixels up to 2x", () => {
    expect(imageSrc(media("abc123"), 400)).toBe("/api/embed-media/abc123?w=400");
    vi.stubGlobal("devicePixelRatio", 1.5);
    expect(imageSrc(media("abc123"), 80)).toBe("/api/embed-media/abc123?w=120");
    vi.stubGlobal("devicePixelRatio", 2);
    expect(imageSrc(media("abc123"), 420)).toBe("/api/embed-media/abc123?w=840");
    vi.stubGlobal("devicePixelRatio", 3);
    expect(imageSrc(media("abc123"), 20)).toBe("/api/embed-media/abc123?w=40");
  });

  it("covers a box with an image of another shape", () => {
    expect(coverWidth(media("a", 1600, 900), { width: 200, height: 300 })).toBe(533);
    expect(coverWidth(media("a", 900, 1600), { width: 200, height: 300 })).toBe(200);
    expect(coverWidth(media("a"), { width: 20, height: 20 })).toBe(20);
    // A box fit for the image itself: its own width, whatever the height's rounding.
    const photo = media("a", 10109, 4542);
    expect(coverWidth(photo, fit(photo.width, photo.height, BARE_MEDIA))).toBe(420);
    expect(galleryCell(2, 1)).toEqual({ width: 200, height: 300 });
    expect(galleryCell(3, 0)).toEqual({ width: 200, height: 300 });
    expect(galleryCell(3, 2)).toEqual({ width: 200, height: 150 });
    expect(galleryCell(4, 0)).toEqual({ width: 200, height: 150 });
  });

  it("gives the viewer as much as the screen can show", () => {
    vi.stubGlobal("screen", { width: 1512, height: 982 });
    vi.stubGlobal("devicePixelRatio", 2);
    expect(viewerSrc(media("big", 4000, 3000))).toBe("/api/embed-media/big?w=2618");
    expect(viewerSrc(media("small", 640, 480))).toBe("/api/embed-media/small?w=1280");
  });
});
