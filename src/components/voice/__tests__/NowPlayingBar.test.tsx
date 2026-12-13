import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";

vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import type { MusicCurrent, MusicEntry, RoomMusic } from "@/types/shared.js";
import { useAuthStore } from "@/stores/auth.js";
import { useMusicStore } from "@/stores/music/index.js";
import { container, render, setupRender } from "@/test/render.js";
import { NowPlayingBar } from "../NowPlayingBar.js";
import { nextChangeMs, timeLeftText } from "../NowPlayingProgress.js";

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

  it("shows a paused track with Play and a pause mark on the cover, crediting who played it, not who paused it", () => {
    playing({ startedAt: null, pausedAt: 42_000, toggled: { paused: true, by: tim } });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(strip()!.dataset.state).toBe("paused");
    expect(button("Play")).not.toBeNull();
    expect(button("Pause")).toBeNull();
    expect(container.querySelector(".call-strip-mark svg")).not.toBeNull();
    expect(credits()).toEqual(["Played by maya"]);
    expect(container.querySelector('button[aria-label^="Paused: So What"]')).not.toBeNull();
  });

  it("follows the room as someone else resumes, without crediting the resume", () => {
    playing({ startedAt: null, pausedAt: 42_000, toggled: { paused: true, by: tim } });
    render(<NowPlayingBar onOpen={() => {}} />);
    playing({ toggled: { paused: false, by: { userId: "u-noah", username: "noah" } } });
    expect(strip()!.dataset.state).toBe("playing");
    expect(button("Pause")).not.toBeNull();
    expect(credits()).toEqual(["Played by maya"]);
    // The whole story is in the credits' title.
    playing({ startedBy: tim, toggled: { paused: true, by: maya } });
    expect(credits()).toEqual(["Added by maya", "Started by tim"]);
    expect(container.querySelector(".call-strip-credits")!.getAttribute("title")).toBe("Added by maya · started by tim");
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

describe("how much of the strip's track is left", () => {
  // The room's clock is this computer's (no offset measured) and held still by fake timers.
  const NOW = 1_800_000_000_000;
  const fill = () => container.querySelector<HTMLElement>(".call-strip-progress-fill");
  const left = () => container.querySelector(".call-strip-left")?.textContent;
  const scale = (el: HTMLElement | null) => Number(/scaleX\(([\d.e-]+)\)/.exec(el?.style.transform ?? "")?.[1]);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("draws the line from where the room is and runs it to the end over the time left", () => {
    playing({ startedAt: NOW - 10_000 });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(scale(fill())).toBeCloseTo(10 / 245, 5);
    expect(fill()!.style.animationDuration).toBe("235000ms");
    expect(fill()!.style.animationDelay).toBe("0ms");
    expect(fill()!.dataset.running).toBe("true");
    // In reduced motion it steps every five seconds instead.
    expect(fill()!.style.getPropertyValue("--steps")).toBe("47");
    expect(left()).toBe("4 min left");
  });

  it("holds the line still where the room paused, and says so", () => {
    playing({ startedAt: null, pausedAt: 42_000, toggled: { paused: true, by: tim } });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(scale(fill())).toBeCloseTo(42 / 245, 5);
    expect(fill()!.style.animationDuration).toBe("");
    expect(fill()!.dataset.running).toBeUndefined();
    expect(left()).toBe("Paused");
  });

  it("starts the line over on a seek, a resume and another track, and only then", () => {
    playing({ startedAt: NOW - 10_000 });
    render(<NowPlayingBar onOpen={() => {}} />);
    const first = fill();
    // Someone else resumes it elsewhere in the room's story: the same start, the same line.
    vi.setSystemTime(NOW + 3_000);
    playing({ startedAt: NOW - 10_000, toggled: { paused: false, by: tim } });
    expect(fill()).toBe(first);
    expect(fill()!.style.animationDuration).toBe("235000ms");
    // A seek to 2:00.
    playing({ startedAt: NOW + 3_000 - 120_000 });
    expect(fill()).not.toBe(first);
    expect(scale(fill())).toBeCloseTo(120 / 245, 5);
    expect(fill()!.style.animationDuration).toBe("125000ms");
    // Paused, then resumed where it paused.
    playing({ startedAt: null, pausedAt: 120_000 });
    expect(fill()!.dataset.running).toBeUndefined();
    playing({ startedAt: NOW + 3_000 + 300 - 120_000 });
    expect(fill()!.style.animationDuration).toBe("125300ms");
    // The next track, scheduled a second ahead: the line waits at its start.
    act(() => useMusicStore.setState({
      room: { current: { entry: next, startedAt: NOW + 4_000, pausedAt: null, loading: false }, queue: [], serverTime: NOW, requests: false, library: true, share: false },
    }));
    expect(scale(fill())).toBe(0);
    expect(fill()!.style.animationDelay).toBe("1000ms");
    expect(fill()!.style.animationDuration).toBe("245000ms");
  });

  it("has no line or words while the track gets ready", () => {
    playing({ startedAt: null, loading: true });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(fill()).toBeNull();
    expect(left()).toBeUndefined();
  });

  it("says what's left in whole minutes, then under a minute, changing only as the words do", async () => {
    playing({ startedAt: NOW - 10_000 });
    render(<NowPlayingBar onOpen={() => {}} />);
    expect(left()).toBe("4 min left");
    // 3:31 left: still 4 by the minute; at 3:29, 3.
    await act(() => vi.advanceTimersByTimeAsync(235_000 - 211_000));
    expect(left()).toBe("4 min left");
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(left()).toBe("3 min left");
    await act(() => vi.advanceTimersByTimeAsync(209_000 - 59_000));
    expect(left()).toBe("Under a minute left");
  });

  it("words the time left plainly and knows when the words next change", () => {
    expect(timeLeftText(245_000)).toBe("4 min left");
    expect(timeLeftText(90_000)).toBe("2 min left");
    expect(timeLeftText(89_999)).toBe("1 min left");
    expect(timeLeftText(60_000)).toBe("1 min left");
    expect(timeLeftText(59_999)).toBe("Under a minute left");
    // 4:05 left reads 4 until 3:30; 1:29 reads 1 until a minute.
    expect(nextChangeMs(245_000)).toBe(35_001);
    expect(nextChangeMs(89_000)).toBe(29_001);
    expect(timeLeftText(245_000 - nextChangeMs(245_000)!)).toBe("3 min left");
    expect(timeLeftText(89_000 - nextChangeMs(89_000)!)).toBe("Under a minute left");
    expect(nextChangeMs(30_000)).toBeNull();
  });
});
