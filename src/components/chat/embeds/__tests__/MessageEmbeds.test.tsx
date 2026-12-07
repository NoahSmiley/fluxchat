import { describe, it, expect, vi } from "vitest";
import { act } from "react";
import type { Embed } from "@/types/shared.js";
import { getLinkPreview } from "@/lib/api/index.js";
import { MessageEmbeds } from "../MessageEmbeds.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

vi.mock("@/lib/api/index.js", () => ({ getLinkPreview: vi.fn(async () => null) }));

const article: Embed = {
  url: "https://news.example/story",
  kind: "article",
  provider: { name: "News" },
  title: "A <b>story</b>",
  description: "Read <script>alert(1)</script> https://more.example/x",
  color: "#0a3d62",
  images: [{ id: "img1", url: "https://news.example/a.jpg", width: 1200, height: 630 }],
};

describe("MessageEmbeds", () => {
  it("renders the server's embeds as cards, text as text, at the media's final size", () => {
    render(<MessageEmbeds links={[article.url]} embeds={[article]} />);
    const card = container.querySelector<HTMLElement>(".embed")!;
    const title = card.querySelector<HTMLAnchorElement>(".embed-title")!;
    expect(title.textContent).toBe("A <b>story</b>");
    expect(title.getAttribute("href")).toBe("https://news.example/story");
    expect(container.querySelector("script, b")).toBeNull();
    expect(card.querySelector(".embed-description a")?.getAttribute("href")).toBe("https://more.example/x");
    const image = card.querySelector<HTMLElement>(".embed-image")!;
    expect(image.style.width).toBe("400px");
    expect(image.style.aspectRatio).toBe("400 / 210");
    expect(card.querySelector("img")?.getAttribute("src")).toBe("/api/embed-media/img1?w=400");
    // Only the author can remove them.
    expect(container.querySelector(".embed-remove")).toBeNull();
  });

  it("shows nothing once the author removed the embeds", () => {
    render(<MessageEmbeds links={[article.url]} embeds={[article]} suppressed />);
    expect(container.innerHTML).toBe("");
  });

  it("asks per link when the server hasn't unfurled a channel message", async () => {
    vi.mocked(getLinkPreview).mockResolvedValueOnce({ ...article, url: "https://fetched.example/", title: "Fetched" });
    render(<MessageEmbeds links={["https://fetched.example/"]} serverPreviews />);
    await act(async () => {});
    expect(container.querySelector(".embed-title")?.textContent).toBe("Fetched");
  });

  it("in a DM, builds the sites' players from the links and asks nobody about any link", async () => {
    vi.mocked(getLinkPreview).mockClear();
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    try {
      const links = ["https://youtu.be/dQw4w9WgXcQ", "https://docs.example/d/1xYz-notes", "https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT"];
      render(<MessageEmbeds links={links} />);
      await act(async () => {});
      const cards = [...container.querySelectorAll<HTMLElement>(".embed")];
      expect(cards.map((card) => card.getAttribute("aria-label"))).toEqual(["YouTube", "Spotify"]);
      // Nothing loads from the sites either until a player is asked for.
      expect(container.querySelector("iframe, img")).toBeNull();
      // The link stays in the text: a card without a title doesn't stand in for it.
      expect(container.querySelector("[data-stands-in]")).toBeNull();

      act(() => cards[0].querySelector<HTMLButtonElement>('[aria-label="Play"]')!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect(container.querySelector("iframe")?.getAttribute("src")).toBe("https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0");
      const play = [...cards[1].querySelectorAll("button")].find((b) => b.textContent === "Play on Spotify")!;
      act(() => play.dispatchEvent(new MouseEvent("click", { bubbles: true })));
      expect([...container.querySelectorAll("iframe")].map((f) => f.getAttribute("src"))).toEqual([
        "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1&rel=0",
        "https://open.spotify.com/embed/track/4cOdK2wGLETKBW3PvgPWqT?utm_source=generator&theme=0",
      ]);
      expect(getLinkPreview).not.toHaveBeenCalled();
      expect(fetched).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("in a DM, shows nothing for links without a player", async () => {
    vi.mocked(getLinkPreview).mockClear();
    render(<MessageEmbeds links={["https://docs.example/d/1xYz-notes", "https://news.example/story"]} />);
    await act(async () => {});
    expect(container.innerHTML).toBe("");
    expect(getLinkPreview).not.toHaveBeenCalled();
  });

  it("gives the author a remove control; Shift skips the confirmation", () => {
    const onRemove = vi.fn();
    render(<MessageEmbeds links={[article.url]} embeds={[article]} onRemove={onRemove} />);
    const remove = container.querySelector<HTMLButtonElement>(".embed-remove")!;
    expect(remove.getAttribute("aria-label")).toBe("Remove embeds");
    act(() => remove.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    act(() => remove.dispatchEvent(new MouseEvent("click", { bubbles: true, shiftKey: true })));
    expect(onRemove.mock.calls).toEqual([[false], [true]]);
  });

  it("loads a player only when asked", () => {
    const video: Embed = {
      url: "https://youtu.be/dQw4w9WgXcQ",
      kind: "video",
      title: "Video",
      images: [{ id: "still", url: "https://i.ytimg.com/x.jpg", width: 1280, height: 720 }],
      player: { kind: "youtube", src: "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ?autoplay=1", width: 1280, height: 720 },
    };
    render(<MessageEmbeds links={[video.url]} embeds={[video]} />);
    expect(container.querySelector("iframe")).toBeNull();
    const play = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    act(() => play.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    const frame = container.querySelector("iframe")!;
    expect(frame.getAttribute("src")).toBe(video.player!.src);
    expect(frame.getAttribute("sandbox")).toContain("allow-scripts");
  });

  it("marks lone media and titled cards so they can stand in for the link", () => {
    const image: Embed = { url: "https://x.example/a.png", kind: "image", images: [{ id: "a", url: "https://x.example/a.png", width: 10, height: 10 }] };
    const titled: Embed = { url: "https://github.com/livekit/rust-sdks", kind: "link", title: "livekit/rust-sdks" };
    const untitled: Embed = { url: "https://x.example/post", kind: "link", description: "Only a description" };
    render(<MessageEmbeds links={[image.url, titled.url, untitled.url]} embeds={[image, titled, untitled]} />);
    expect([...container.querySelectorAll(".embed-slot")].map((slot) => slot.hasAttribute("data-stands-in"))).toEqual([true, true, false]);
  });
});
