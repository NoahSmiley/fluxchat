import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ListeningSession, QueueItem } from "@/types/shared.js";
import type { SpotifyPlayerState } from "@/stores/spotify/index.js";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useYouTubeStore } from "@/stores/youtube.js";
import { MusicPanel } from "../MusicPanel.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const spotifyInitial = useSpotifyStore.getState();
const youtubeInitial = useYouTubeStore.getState();
const session = { id: "s1", voiceChannelId: "vc", hostUserId: "me" } as ListeningSession;
const playing: SpotifyPlayerState = {
  paused: false,
  position: 30_000,
  duration: 200_000,
  track_window: {
    current_track: { uri: "spotify:track:1", name: "Song", artists: [{ name: "A" }, { name: "B" }], album: { name: "LP", images: [{ url: "art.jpg" }] }, duration_ms: 200_000 },
  },
};

let container: HTMLDivElement;
let root: Root;

const text = () => container.textContent ?? "";
const render = () => act(async () => root.render(<MusicPanel voiceChannelId="vc" />));

beforeEach(() => {
  useSpotifyStore.setState(spotifyInitial, true);
  useYouTubeStore.setState(youtubeInitial, true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

describe("MusicPanel", () => {
  it("asks to link Spotify first", async () => {
    await render();
    expect(text()).toContain("Link your Spotify account");
  });

  it("starts a jam session for the channel", async () => {
    const startSession = vi.fn(async () => {});
    useSpotifyStore.setState({ account: { linked: true }, startSession });
    await render();

    act(() => [...container.querySelectorAll("button")].find((b) => b.textContent === "Start jam session")!.click());
    expect(startSession).toHaveBeenCalledWith("vc");
  });

  it("shows the Spotify track, the queue and the host controls", async () => {
    useSpotifyStore.setState({
      account: { linked: true },
      session,
      isHost: true,
      playerState: playing,
      queue: [{ id: "q1", trackUri: "spotify:track:2", trackName: "Next Up", trackArtist: "C", source: "spotify" } as QueueItem],
    });
    await render();

    expect(container.querySelector(".music-track-name")?.textContent).toBe("Song");
    expect(container.querySelector(".music-track-artist")?.textContent).toBe("A, B");
    expect(container.querySelector(".music-progress-time")?.textContent).toBe("0:30");
    expect(container.querySelector(".music-queue-count")?.textContent).toBe("1");
    expect(text()).toContain("Next Up");
    expect(text()).toContain("End session");
  });

  it("prefers the YouTube track while one is loaded", async () => {
    useSpotifyStore.setState({ account: { linked: true }, session, playerState: playing });
    useYouTubeStore.setState({ youtubeTrack: { id: "v", name: "Video", artist: "Channel", imageUrl: "", durationMs: 1000 } });
    await render();

    expect(container.querySelector(".music-track-name")?.textContent).toBe("Video");
  });

  it("searches YouTube when a YouTube link is pasted", async () => {
    const searchYouTube = vi.fn(async () => {});
    const searchTracks = vi.fn(async () => {});
    useSpotifyStore.setState({ account: { linked: true }, session, searchInput: "https://youtu.be/abc", searchTracks });
    useYouTubeStore.setState({ searchYouTube });
    await render();

    act(() => {
      container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    expect(searchYouTube).toHaveBeenCalledWith("https://youtu.be/abc");
    expect(searchTracks).not.toHaveBeenCalled();
    expect(useSpotifyStore.getState().searchSource).toBe("youtube");
  });
});
