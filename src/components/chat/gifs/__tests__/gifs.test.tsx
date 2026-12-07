// GIFs in the app: the picker's tab in each of its states, favorites, sending in a channel (shared
// with the provider first) and in a DM (never), the DM tile that loads nothing until Show, and the
// picker opening on the right tab from each button.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { Gif, GifPage } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getGifStatus: vi.fn(),
  getTrendingGifs: vi.fn(),
  searchGifs: vi.fn(),
  getGifFavorites: vi.fn(),
  addGifFavorite: vi.fn(async () => undefined),
  removeGifFavorite: vi.fn(async () => undefined),
  shareGif: vi.fn(),
  getLinkPreview: vi.fn(),
  getStickers: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { ApiError } from "@/lib/api/base.js";
import { sentInDm, useGifStore } from "@/stores/gifs.js";
import { useChatStore } from "@/stores/chat/index.js";
import { Composer } from "@/components/chat/Composer.js";
import { MessageEmbeds } from "@/components/chat/embeds/MessageEmbeds.js";
import { GifTab } from "@/components/chat/gifs/GifTab.js";
import { titleFromLink } from "@/components/chat/gifs/DmGif.js";
import { container, render, setupRender } from "@/test/render.js";

setupRender();

const SHARE = "https://klipy.com/gifs/";
const ON = { enabled: true, provider: "KLIPY", shareUrl: SHARE };

function gif(id: string, title: string, width = 220, height = 124): Gif {
  return {
    id, title, url: `${SHARE}${id}`,
    preview: { id: `p${id.length}${title.length}`.padEnd(32, "0"), width, height, contentType: "image/webp" },
    full: { id: `f${id.length}${title.length}`.padEnd(32, "0"), width: 498, height: 280, contentType: "video/mp4" },
  };
}
const HELLO = gif("hello-hi-662", "Hello");
const THUMBS = gif("thumbs-up-12", "Thumbs up", 220, 220);
const CAT = gif("cat-typing-5", "Cat typing", 220, 165);
const page = (gifs: Gif[], next: number | null = null): GifPage => ({ gifs, next });

const tick = () => act(async () => {});
const wait = (ms: number) => act(() => new Promise<void>((done) => setTimeout(done, ms)));
const titles = () => [...document.querySelectorAll(".xp-gif-pick")].map((b) => b.getAttribute("aria-label"));

function typeIn(input: HTMLInputElement, value: string) {
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  sentInDm.clear();
  vi.stubGlobal("IntersectionObserver", class { observe() {} unobserve() {} disconnect() {} });
  Element.prototype.scrollTo ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  useChatStore.setState({ servers: [{ id: "srv", name: "flux", ownerId: "u1", createdAt: "", role: "member" }], activeServerId: "srv" });
  useGifStore.setState({ status: ON, favorites: null });
  vi.mocked(api.getGifFavorites).mockResolvedValue({ ids: [], gifs: [] });
  vi.mocked(api.getTrendingGifs).mockResolvedValue(page([HELLO, THUMBS], 2));
  vi.mocked(api.searchGifs).mockResolvedValue(page([CAT]));
});
afterEach(() => vi.unstubAllGlobals());

describe("the GIFs tab", () => {
  it("names the provider in its search, and shows trending in two columns, sized before they load", async () => {
    render(<GifTab onPick={() => {}} />);
    expect(container.querySelector('[aria-label="Loading GIFs"]')).not.toBeNull();
    await tick();
    const search = container.querySelector<HTMLInputElement>(".ep-search input")!;
    expect(search.placeholder).toBe("Search KLIPY");
    expect(container.querySelector(".ep-section-title")!.textContent).toBe("Trending");
    expect(titles()).toEqual(["Hello", "Thumbs up"]);
    // Each in the shorter column: the second starts the right one.
    expect([...container.querySelectorAll(".xp-gif-column")].map((c) => c.querySelectorAll(".xp-gif").length)).toEqual([1, 1]);
    const tile = container.querySelector<HTMLElement>(".xp-gif")!;
    expect(tile.style.height).toBe(`${Math.round((156 * 124) / 220)}px`);
    expect(tile.querySelector("img")!.getAttribute("src")).toBe(`/api/embed-media/${HELLO.preview.id}`);
  });

  it("searches as you stop typing, and says so when nothing matches", async () => {
    render(<GifTab onPick={() => {}} />);
    await tick();
    const search = container.querySelector<HTMLInputElement>(".ep-search input")!;
    typeIn(search, "  cat  ");
    expect(api.searchGifs).not.toHaveBeenCalled();
    await wait(350);
    expect(api.searchGifs).toHaveBeenCalledWith("cat", 1);
    expect(titles()).toEqual(["Cat typing"]);
    expect(container.querySelector(".ep-section-title")).toBeNull();

    vi.mocked(api.searchGifs).mockResolvedValue(page([]));
    typeIn(search, "zzzz");
    await wait(350);
    expect(container.querySelector(".xp-empty")!.textContent).toBe("No GIFs match");
  });

  it("says what went wrong, with Retry, and the server's own words when it holds you off", async () => {
    vi.mocked(api.getTrendingGifs).mockRejectedValueOnce(new Error("offline"));
    render(<GifTab onPick={() => {}} />);
    await tick();
    expect(container.querySelector(".xp-state")!.textContent).toContain("Couldn't load GIFs.");
    vi.mocked(api.getTrendingGifs).mockRejectedValueOnce(new ApiError(429, { error: "That's a lot of GIFs. Try again in a minute." }));
    act(() => container.querySelector<HTMLButtonElement>(".xp-state button")!.click());
    await tick();
    expect(container.querySelector(".xp-state")!.textContent).toContain("That's a lot of GIFs. Try again in a minute.");
    act(() => container.querySelector<HTMLButtonElement>(".xp-state button")!.click());
    await tick();
    expect(titles()).toEqual(["Hello", "Thumbs up"]);
  });

  it("keeps favorites with a star, shown first", async () => {
    vi.mocked(api.getGifFavorites).mockResolvedValue({ ids: [THUMBS.id], gifs: [THUMBS] });
    render(<GifTab onPick={() => {}} />);
    await tick();
    expect([...container.querySelectorAll(".ep-section-title")].map((t) => t.textContent)).toEqual(["Favorites", "Trending"]);
    expect(titles()).toEqual(["Thumbs up", "Hello", "Thumbs up"]);

    const star = () => container.querySelector<HTMLButtonElement>('[aria-label="Add Hello to favorites"], [aria-label="Remove Hello from favorites"]')!;
    expect(star().getAttribute("aria-pressed")).toBe("false");
    await act(async () => star().click());
    expect(api.addGifFavorite).toHaveBeenCalledWith("hello-hi-662");
    expect(star().getAttribute("aria-pressed")).toBe("true");
    expect(titles()).toEqual(["Hello", "Thumbs up", "Hello", "Thumbs up"]);

    await act(async () => star().click());
    expect(api.removeGifFavorite).toHaveBeenCalledWith("hello-hi-662");
    expect(titles()).toEqual(["Thumbs up", "Hello", "Thumbs up"]);
  });

  it("tells admins, while GIFs are off, that the server needs a key and where it goes", () => {
    useGifStore.setState({ status: { enabled: false, keyMissing: true } });
    render(<GifTab onPick={() => {}} />);
    expect(container.textContent).toBe("GIFs need a KLIPY key on the server.It goes in the server's environment as GIF_API_KEY, with GIF_PROVIDER=klipy.");
    expect(api.getTrendingGifs).not.toHaveBeenCalled();
  });
});

describe("the composer's GIF button", () => {
  const composer = (where: "channel" | "dm", send = vi.fn(() => true)) => {
    render(<Composer draftKey="c1" placeholder="Message" onSend={vi.fn(() => true)} memberNames={new Set()} expressions={{ where, send }} />);
    return send;
  };
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`.composer button[aria-label="${label}"]`);
  const checkedTab = () => document.querySelector('.xp-tabs [role=radio][aria-checked="true"]')?.textContent;

  it("is hidden from members while GIFs are off; admins see it and the tab", async () => {
    useGifStore.setState({ status: { enabled: false } });
    composer("channel");
    expect(button("GIFs")).toBeNull();
    act(() => button("Emoji")!.click());
    await vi.waitFor(() => expect(document.querySelector(".xp-tabs")).not.toBeNull());
    expect([...document.querySelectorAll(".xp-tabs [role=radio]")].map((t) => t.textContent)).toEqual(["Emoji", "Stickers"]);

    act(() => useGifStore.setState({ status: { enabled: false, keyMissing: true } }));
    expect(button("GIFs")).not.toBeNull();
  });

  it("opens the picker on GIFs, and the emoji button on Emoji", async () => {
    composer("channel");
    act(() => button("GIFs")!.click());
    await vi.waitFor(() => expect(checkedTab()).toBe("GIFs"));
    expect(document.querySelector<HTMLInputElement>(".ep-search input")!.placeholder).toBe("Search KLIPY");
    act(() => button("GIFs")!.click());
    expect(document.querySelector(".ep")).toBeNull();
    act(() => button("Emoji")!.click());
    await vi.waitFor(() => expect(checkedTab()).toBe("Emoji"));
  });

  it("in a channel, shares the GIF with the provider, then sends its link", async () => {
    const order: string[] = [];
    vi.mocked(api.shareGif).mockImplementation(async () => {
      order.push("share");
      return { url: HELLO.url };
    });
    const send = composer("channel", vi.fn(() => {
      order.push("send");
      return true;
    }));
    act(() => button("GIFs")!.click());
    await vi.waitFor(() => expect(document.querySelector(".xp-gif-pick")).not.toBeNull());
    await act(async () => document.querySelector<HTMLButtonElement>('.xp-gif-pick[aria-label="Hello"]')!.click());
    expect(api.shareGif).toHaveBeenCalledWith("hello-hi-662", "");
    expect(send).toHaveBeenCalledWith(HELLO.url);
    expect(order).toEqual(["share", "send"]);
    expect(document.querySelector(".ep")).toBeNull();
  });

  it("in a DM, sends its link without telling anyone, and remembers it to show it", async () => {
    const send = composer("dm");
    act(() => button("GIFs")!.click());
    await vi.waitFor(() => expect(document.querySelector(".xp-gif-pick")).not.toBeNull());
    await act(async () => document.querySelector<HTMLButtonElement>('.xp-gif-pick[aria-label="Thumbs up"]')!.click());
    expect(send).toHaveBeenCalledWith(THUMBS.url);
    expect(api.shareGif).not.toHaveBeenCalled();
    expect(sentInDm.get(THUMBS.url)).toBe(THUMBS);
  });
});

describe("a GIF in a DM", () => {
  it("is a quiet tile with its title from the link, and nothing loads until Show", async () => {
    const shown = { url: HELLO.url, kind: "gifv" as const, title: "Hello", video: { id: HELLO.full.id, url: "https://static.klipy.com/x.mp4", width: 498, height: 280, contentType: "video/mp4" } };
    vi.mocked(api.getLinkPreview).mockResolvedValue(shown);
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    render(<MessageEmbeds links={[HELLO.url]} dm />);
    await tick();
    const tile = container.querySelector(".dm-gif")!;
    expect(tile.textContent).toBe("GIFHello hiShow");
    expect(tile.closest(".embed-slot")!.hasAttribute("data-stands-in")).toBe(true);
    expect(container.querySelector("img, video")).toBeNull();
    expect(api.getLinkPreview).not.toHaveBeenCalled();
    expect(fetched).not.toHaveBeenCalled();

    await act(async () => tile.querySelector("button")!.click());
    expect(api.getLinkPreview).toHaveBeenCalledTimes(1);
    expect(api.getLinkPreview).toHaveBeenCalledWith(HELLO.url);
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe(`/api/embed-media/${HELLO.full.id}`);
    expect(video.loop && video.muted).toBe(true);
  });

  it("shows the sender's own GIF from what the picker loaded, asking nothing", async () => {
    sentInDm.set(THUMBS.url, THUMBS);
    render(<MessageEmbeds links={[THUMBS.url]} dm />);
    await tick();
    expect(container.querySelector(".dm-gif")).toBeNull();
    expect(container.querySelector("img")!.getAttribute("src")).toBe(`/api/embed-media/${THUMBS.preview.id}`);
    expect(api.getLinkPreview).not.toHaveBeenCalled();
  });

  it("only for the provider's links, and never in a channel", async () => {
    render(<div><MessageEmbeds links={["https://example.com/gifs/hello"]} dm /><MessageEmbeds links={[HELLO.url]} embeds={[]} serverPreviews /></div>);
    await tick();
    expect(container.querySelector(".dm-gif")).toBeNull();
  });

  it("reads a title from the link", () => {
    expect(titleFromLink("https://klipy.com/gifs/hello-hi-662", SHARE)).toBe("Hello hi");
    expect(titleFromLink("https://klipy.com/gifs/thumbs_up/", SHARE)).toBe("Thumbs up");
    expect(titleFromLink("https://klipy.com/gifs/%E0%A4%A", SHARE)).toBe("%E0%A4%A");
    expect(titleFromLink("https://klipy.com/gifs/", SHARE)).toBe("GIF");
  });
});
