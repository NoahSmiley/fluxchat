import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { MusicEntry, RoomMusic } from "@/types/shared.js";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useMusicStore } from "@/stores/music/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { MusicPanel } from "../MusicPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const musicInitial = useMusicStore.getState();

const flac: MusicEntry = {
  id: "e1", source: "library", sourceId: "t1", title: "Harder, Better, Faster, Stronger", artist: "Daft Punk",
  album: "Discovery", durationMs: 224_000, addedBy: "u1", addedByName: "maya", art: "http://flux.test/api/music/art/al1",
  quality: { codec: "flac", lossless: true, bitDepth: 16, sampleRate: 44_100, bitrate: 1_000_000 },
};
const video: MusicEntry = {
  id: "e2", source: "youtube", sourceId: "gAjR4_CbPpQ", title: "Around the World", artist: "Daft Punk",
  durationMs: 240_000, addedBy: "u2", addedByName: "tim", art: "https://i.ytimg.com/vi/gAjR4_CbPpQ/mqdefault.jpg",
};

function room(changes: Partial<RoomMusic> = {}): RoomMusic {
  return {
    current: { entry: flac, startedAt: Date.now() - 30_000, pausedAt: null, loading: false },
    queue: [video], serverTime: Date.now(), requests: true, library: true, share: false, ...changes,
  };
}

let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const render = () => act(async () => root.render(<MusicPanel />));
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === label || b.textContent === label);

beforeEach(() => {
  useMusicStore.setState(musicInitial, true);
  useMusicStore.setState({ channelId: "vc" });
  useAuthStore.setState({ user: { id: "u1", username: "maya" } as never });
  useChatStore.setState({ members: [{ userId: "u1", role: "member" } as never] });
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe("MusicPanel", () => {
  it("is ready to search with nothing playing, with no account to link", async () => {
    await render();
    expect(text()).toContain("Nothing playing");
    expect(container.querySelector('input[aria-label="Search for a track"]')).not.toBeNull();
    expect(text()).not.toMatch(/Spotify|session/i);
  });

  it("shows the track everyone hears, what plays, and who queued what", async () => {
    useMusicStore.setState({ room: room(), playback: { codec: "opus", lossless: false, bitrate: 256_000, reason: null, buffering: false, matchDb: null } });
    await render();
    expect(text()).toContain("Harder, Better, Faster, Stronger");
    expect(text()).toContain("Daft Punk · Discovery");
    expect(text()).toContain("Opus 256");
    expect(container.querySelector(".music-track-source")!.getAttribute("title")).toBe("The file: FLAC · 16-bit · 44.1 kHz");
    expect(text()).toContain("0:30");
    expect(text()).toContain("Around the World");
    expect(text()).toContain("added by tim");
    expect(container.querySelector(".music-track-credits")!.textContent).toBe("Added by you");
    expect(container.querySelector<HTMLElement>(".music-now-playing")!.dataset.state).toBe("playing");
    expect(container.querySelector('.music-queue [title="YouTube"]')).not.toBeNull();
    expect(container.querySelector<HTMLImageElement>(".music-art")!.src).toMatch(/\/api\/music\/art\/al1\?w=\d+$/);
  });

  it("sends play, pause and skip to the room", async () => {
    const pause = vi.fn(async () => {});
    const skip = vi.fn(async () => {});
    const remove = vi.fn(async () => {});
    useMusicStore.setState({ room: room(), pause, skip, remove });
    await render();
    await act(async () => button("Pause")!.click());
    await act(async () => button("Skip")!.click());
    await act(async () => button("Remove Around the World")!.click());
    expect(pause).toHaveBeenCalled();
    expect(skip).toHaveBeenCalled();
    expect(remove).toHaveBeenCalledWith("e2");
  });

  it("shows a paused track as paused, with who paused it after who played it", async () => {
    const current = {
      entry: flac, startedAt: null, pausedAt: 30_000, loading: false,
      startedBy: { userId: "u2", username: "tim" }, toggled: { paused: true, by: { userId: "u3", username: "sam" } },
    };
    useMusicStore.setState({ room: room({ current }) });
    await render();
    expect(container.querySelector<HTMLElement>(".music-now-playing")!.dataset.state).toBe("paused");
    expect(button("Play")).toBeDefined();
    expect(button("Pause")).toBeUndefined();
    expect(container.querySelector(".music-track-credits")!.textContent).toBe("Added by you · started by tim");
  });

  it("says what plays, why Opus when lossless was chosen, and switches lossless", async () => {
    const retryLossless = vi.fn();
    const setLossless = vi.fn();
    const opus = { codec: "opus", lossless: false, bitrate: 256_000, buffering: false, matchDb: null };
    useMusicStore.setState({ room: room(), retryLossless, setLossless, lossless: false, playback: { ...opus, reason: null } });
    await render();
    expect(text()).toContain("Opus 256");
    expect(text()).not.toContain("·  ");
    const toggle = container.querySelector('[role="switch"][aria-label="Lossless"]') as HTMLButtonElement;
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    await act(async () => toggle.click());
    expect(setLossless).toHaveBeenCalledWith(true);

    useMusicStore.setState({ lossless: true, playback: { ...opus, reason: "connection" } });
    await render();
    expect(text()).toContain("Opus 256 · your connection");
    await act(async () => button("Try lossless")!.click());
    expect(retryLossless).toHaveBeenCalled();

    useMusicStore.setState({ playback: { ...opus, reason: "share" } });
    await render();
    expect(text()).toContain("Opus 256 · screen share on");
    expect(button("Try lossless")).toBeUndefined();

    useMusicStore.setState({ playback: { codec: "flac", lossless: true, bitrate: 900_000, reason: null, buffering: false, matchDb: null } });
    await render();
    expect(text()).toContain("Lossless");
    expect(container.querySelector(".music-track-source")!.getAttribute("title")).toBe("The file: FLAC · 16-bit · 44.1 kHz");

    // Volume matching is one gain as it plays: the lossless stream is still the file's own audio.
    useMusicStore.setState({ playback: { codec: "flac", lossless: true, bitrate: 900_000, reason: null, buffering: false, matchDb: -4.2 } });
    await render();
    expect(text()).toContain("Lossless");
    expect(container.querySelector(".music-track-source")!.getAttribute("title")).toBe(
      "The file: FLAC · 16-bit · 44.1 kHz\nVolume matching turns it down 4.2 dB as it plays; the stream is the file's own audio, bit for bit",
    );
    useMusicStore.setState({ playback: { ...opus, reason: null, matchDb: 3 } });
    await render();
    expect(container.querySelector(".music-track-source")!.getAttribute("title")).toBe(
      "The file: FLAC · 16-bit · 44.1 kHz\nVolume matching turns it up 3.0 dB as it plays",
    );
  });

  it("waits for a YouTube track's audio, and never offers to ask for its album", async () => {
    const waiting = room({ current: { entry: video, startedAt: null, pausedAt: null, loading: true }, queue: [] });
    useChatStore.setState({ members: [{ userId: "u1", role: "admin" } as never] });
    useMusicStore.setState({ room: waiting });
    await render();
    expect(text()).toContain("Getting it from YouTube");
    expect(text()).toContain("YouTube");
    expect(text()).not.toContain("Ask for this album");
  });

  it("shows what went wrong lately", async () => {
    useMusicStore.setState({ room: room({ notice: { text: "Skipped Song: YouTube wouldn't give it", at: Date.now() } }) });
    await render();
    expect(text()).toContain("Skipped Song: YouTube wouldn't give it");
  });

  it("lists the library first, marked lossless, then YouTube, and plays a pick", async () => {
    const add = vi.fn(async () => {});
    useMusicStore.setState({
      query: "harder",
      add,
      library: [{ id: "t1", title: "Harder, Better, Faster, Stronger", artist: "Daft Punk", album: "Discovery", durationMs: 224_000, quality: { codec: "flac", lossless: true } }],
      youtube: [{ id: "liveliveliv", title: "Harder Better Faster Stronger (Live)", channel: "Daft Punk", durationMs: 330_000, thumbnail: "https://i.ytimg.com/x.jpg" }],
    });
    await render();
    const sections = [...container.querySelectorAll(".music-results")].map((s) => s.getAttribute("aria-label"));
    expect(sections).toEqual(["In the library", "YouTube"]);
    const library = container.querySelector('[aria-label="In the library"]')!;
    expect(library.textContent).toContain("Lossless");
    expect(library.textContent).toContain("Daft Punk · Discovery · 3:44");
    expect(container.querySelector('[aria-label="YouTube"]')!.textContent).toContain("5:30");
    await act(async () => button("Play Harder, Better, Faster, Stronger now")!.click());
    expect(add).toHaveBeenCalledWith("library", "t1", true);
    await act(async () => button("Add Harder Better Faster Stronger (Live) to the queue")!.click());
    expect(add).toHaveBeenCalledWith("youtube", "liveliveliv");
  });

  it("says quietly that the library is loading, and plainly when it isn't answering", async () => {
    useMusicStore.setState({ room: room(), query: "harder", library: [], libraryStatus: "loading", youtube: [] });
    await render();
    const loading = [...container.querySelectorAll(".music-search-status")].find((n) => n.textContent === "Loading the library…")!;
    expect(loading).toBeDefined();
    expect(loading.classList.contains("music-search-error")).toBe(false);
    expect(text()).not.toContain("Not in the library");

    useMusicStore.setState({ libraryStatus: "unavailable" });
    await render();
    const failed = [...container.querySelectorAll(".music-search-status")].find((n) => n.textContent === "The library isn't answering")!;
    expect(failed.classList.contains("music-search-error")).toBe(true);
  });

  it("says a song isn't in the library, and leaves the section out with no library at all", async () => {
    useMusicStore.setState({ query: "obscure", library: [], youtubeSearching: true });
    await render();
    expect(text()).toContain("Not in the library");
    expect(text()).toContain("Searching YouTube");
    useMusicStore.setState({ libraryStatus: "off" });
    await render();
    expect(container.querySelector('[aria-label="In the library"]')).toBeNull();
  });
});

describe("MusicPanel: a track change", () => {
  const third: MusicEntry = { ...flac, id: "e3", title: "One More Time", art: undefined };
  const playing = (entry: MusicEntry) => room({ current: { entry, startedAt: Date.now(), pausedAt: null, loading: false } });
  const covers = () => [...container.querySelectorAll<HTMLElement>(".music-art")];
  /** Covers in the player's flow, not in a copy on its way out. */
  const inFlow = () => covers().filter((c) => !c.closest("[data-glide-ghost]"));
  const copies = () => [...container.querySelectorAll<HTMLElement>(".music-now-playing [data-glide-ghost]")];
  const sameKey = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.some((call) => String(call[0]).includes("same key"));

  afterEach(() => {
    vi.restoreAllMocks();
    // @ts-expect-error jsdom has none; the test puts them there
    delete Element.prototype.getAnimations;
    // @ts-expect-error as above
    delete Element.prototype.animate;
  });

  it("is one cover moving to the next in its place: the last one's copy leaves over it, out of the flow", async () => {
    const played: { el: Element; frames: Keyframe[] }[] = [];
    Element.prototype.getAnimations = () => [];
    Element.prototype.animate = function (this: Element, frames: Keyframe[] | PropertyIndexedKeyframes | null) {
      played.push({ el: this, frames: frames as Keyframe[] });
      return { id: "", onfinish: null, cancel() {} } as unknown as Animation;
    };
    const errors = vi.spyOn(console, "error");
    useMusicStore.setState({ room: playing(flac) });
    await render();
    // The track the tab opens on just shows.
    expect(played).toEqual([]);

    // Two changes, the second before the first one's copy has gone.
    for (const entry of [video, third]) {
      useMusicStore.setState({ room: playing(entry) });
      await render();
      expect(inFlow()).toHaveLength(1);
      expect(container.querySelector(".music-track:not([data-glide-ghost]) .music-track-name")!.textContent).toBe(entry.title);
    }
    expect(inFlow()[0].classList.contains("music-art-empty")).toBe(true);
    // One copy at a time, standing over the spot rather than in the flow, out of reach.
    const [copy] = copies();
    expect(copies()).toHaveLength(1);
    expect([copy.style.position, copy.inert, copy.getAttribute("aria-hidden")]).toEqual(["absolute", true, "true"]);
    expect(copy.querySelector(".music-track-name")!.textContent).toBe("Around the World");
    // It leaves to the left as the next comes in from the right.
    const arriving = container.querySelector(".music-track:not([data-glide-ghost])");
    expect(played.find((p) => p.el === arriving)!.frames[0]).toMatchObject({ transform: "translate(32px, 0px)" });
    expect(played.find((p) => p.el === copy)!.frames.slice(-1)[0]).toMatchObject({ transform: "translate(-32px, 0px)" });
    expect(sameKey(errors)).toBe(false);
  });

  it("never piles covers up where nothing animates", async () => {
    const errors = vi.spyOn(console, "error");
    useMusicStore.setState({ room: playing(flac) });
    await render();
    for (const entry of [video, third, flac]) {
      useMusicStore.setState({ room: playing(entry) });
      await render();
      expect(covers()).toHaveLength(1);
    }
    expect(covers()[0].getAttribute("src")).toMatch(/\/api\/music\/art\/al1\?w=\d+$/);
    expect(sameKey(errors)).toBe(false);
  });

  it("fetches the next track's cover while this one plays", async () => {
    const fetched: string[] = [];
    vi.stubGlobal("Image", class {
      set src(url: string) {
        fetched.push(url);
      }
    });
    try {
      useMusicStore.setState({ room: room() });
      await render();
      expect(fetched).toEqual(["https://i.ytimg.com/vi/gAjR4_CbPpQ/mqdefault.jpg"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
