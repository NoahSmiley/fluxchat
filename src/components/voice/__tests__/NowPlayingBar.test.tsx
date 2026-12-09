import { describe, it, expect, vi, beforeEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import type { MusicCurrent, MusicEntry, RoomMusic } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useMusicStore } from "@/stores/music/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { NowPlayingBar } from "../NowPlayingBar.js";

setupRender();

const musicInitial = useMusicStore.getState();
const song: MusicEntry = {
  id: "e1", source: "library", sourceId: "t1", title: "So What", artist: "Miles Davis", durationMs: 245_000,
  addedBy: "u-maya", addedByName: "maya",
};
const next: MusicEntry = { ...song, id: "e2", sourceId: "t2", title: "Blue in Green", addedBy: "u-tim", addedByName: "tim" };
const maya = { userId: "u-maya", username: "maya" };
const tim = { userId: "u-tim", username: "tim" };

function playing(current: Partial<MusicCurrent> = {}) {
  const room: RoomMusic = {
    current: { entry: song, startedAt: Date.now() - 10_000, pausedAt: null, loading: false, startedBy: maya, ...current },
    queue: [next], serverTime: Date.now(), requests: false, library: true, share: false,
  };
  act(() => useMusicStore.setState({ room }));
}

const strip = () => container.querySelector<HTMLElement>(".call-strip");
const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
const credits = () => [...container.querySelectorAll(".call-strip-credit")].map((c) => c.textContent);

beforeEach(() => {
  useMusicStore.setState(musicInitial, true);
  useMusicStore.setState({ channelId: "vc" });
  useAuthStore.setState({ user: { id: "u-noah", username: "noah" } as never });
});

describe("the call's music strip", () => {
  it("is not there with nothing playing", () => {
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(strip()).toBeNull();
  });

  it("shows a playing track with Pause, a bare cover, and who played it", () => {
    playing();
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(strip()!.dataset.state).toBe("playing");
    expect(button("Pause")).not.toBeNull();
    expect(button("Play")).toBeNull();
    expect(container.querySelector(".call-strip-mark")).toBeNull();
    expect(credits()).toEqual(["Played by maya"]);
    expect(container.querySelector('button[aria-label^="Now playing: So What by Miles Davis"]')).not.toBeNull();
  });

  it("shows a paused track with Play, a pause mark on the cover, and who paused it", () => {
    playing({ startedAt: null, pausedAt: 42_000, toggled: { paused: true, by: tim } });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(strip()!.dataset.state).toBe("paused");
    expect(button("Play")).not.toBeNull();
    expect(button("Pause")).toBeNull();
    expect(container.querySelector(".call-strip-mark svg")).not.toBeNull();
    expect(credits()).toEqual(["Played by maya", "Paused by tim"]);
    expect(container.querySelector('button[aria-label^="Paused: So What"]')).not.toBeNull();
  });

  it("follows the room as someone else resumes, and says when it was you", () => {
    playing({ startedAt: null, pausedAt: 42_000, toggled: { paused: true, by: tim } });
    render(<NowPlayingBar onOpen={() => {}} />);
    playing({ toggled: { paused: false, by: { userId: "u-noah", username: "noah" } } });
    expect(strip()!.dataset.state).toBe("playing");
    expect(button("Pause")).not.toBeNull();
    expect(credits()).toEqual(["Played by maya", "Resumed by you"]);
    // The whole story is in the credits' title.
    playing({ startedBy: tim, toggled: { paused: true, by: maya } });
    expect(credits()).toEqual(["Added by maya", "Paused by maya"]);
    expect(container.querySelector(".call-strip-credits")!.getAttribute("title")).toBe("Added by maya · started by tim · paused by maya");
  });

  it("holds Play while the server gets the track ready", () => {
    playing({ startedAt: null, loading: true });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(strip()!.dataset.state).toBe("loading");
    expect(button("Pause")!.disabled).toBe(true);
    expect(container.querySelector(".call-strip-mark .ui-spinner")).not.toBeNull();
  });

  it("sends play, pause and skip to the room, and opens the music tab from the track", () => {
    const play = vi.fn(async () => {});
    const pause = vi.fn(async () => {});
    const skip = vi.fn(async () => {});
    const onOpen = vi.fn();
    useMusicStore.setState({ play, pause, skip });
    playing();
    render(<NowPlayingBar onOpen={onOpen} />);
    act(() => button("Pause")!.click());
    expect(pause).toHaveBeenCalledOnce();
    act(() => button("Skip to Blue in Green")!.click());
    expect(skip).toHaveBeenCalledOnce();
    playing({ startedAt: null, pausedAt: 1_000 });
    act(() => button("Play")!.click());
    expect(play).toHaveBeenCalledOnce();
    act(() => container.querySelector<HTMLButtonElement>(".call-strip-open")!.click());
    expect(onOpen).toHaveBeenCalledOnce();
    expect(play).toHaveBeenCalledOnce();
  });
});
