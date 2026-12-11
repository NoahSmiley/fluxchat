import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { MemberWithUser } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  getDMChannels: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { ProfileCardHost } from "@/components/profile/ProfileCardHost.js";
import { HOVER_OPEN_MS, closeProfileCard, useProfileCard } from "@/components/profile/cardStore.js";
import { VOLUME_CLOSE_MS, VOLUME_OPEN_MS } from "../HoverVolume.js";
import { container, render, setupRender } from "@/test/render.js";
import { VoiceStage, type CallParticipant } from "../VoiceStage.js";

setupRender();

const member = (userId: string, username: string, extra: Partial<MemberWithUser> = {}): MemberWithUser => ({
  userId, serverId: "s1", role: "member", joinedAt: "2026-12-01T10:00:00Z", username, image: null, bannerCss: null, ...extra,
});
const MEMBERS = [member("me", "noah", { role: "owner" }), member("bob", "bob"), member("cat", "cat"), member("dan", "dan")];
const person = (userId: string, extra: Partial<CallParticipant> = {}): CallParticipant => ({
  userId, username: MEMBERS.find((m) => m.userId === userId)?.username ?? userId, isMuted: false, isDeafened: false, ...extra,
});
const voiceInitial = useVoiceStore.getState();

const face = (userId: string) => {
  const name = MEMBERS.find((m) => m.userId === userId)!.username;
  return [...container.querySelectorAll<HTMLElement>(".call-face")].find((f) => f.querySelector(".call-face-name")?.textContent === name)!;
};
const faceButton = (userId: string) => face(userId).querySelector<HTMLButtonElement>(".call-face-button")!;
const nameButton = (userId: string) => face(userId).querySelector<HTMLButtonElement>(".call-face-name")!;
const faceSizes = () => [...container.querySelectorAll<HTMLElement>(".call-face .ui-avatar")].map((a) => a.style.getPropertyValue("--avatar-size"));
const volumePanel = () => document.querySelector<HTMLElement>('[role="dialog"][aria-label^="Volume for"]');
const card = () => document.querySelector<HTMLElement>(".profile-card");

/** Pointing, as React hears it: it makes pointer enter and leave from pointerover and pointerout. */
function point(from: Element | null, to: Element | null) {
  act(() => {
    if (from) from.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: to }));
    if (to) to.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: from }));
  });
}

function stage(participants: CallParticipant[], { sharers = [] as string[], onWatch = vi.fn(), watched = null as string | null } = {}) {
  render(
    <>
      <VoiceStage participants={participants} members={MEMBERS} screenSharerIds={new Set(sharers)} onWatch={onWatch} watchedId={watched} />
      <ProfileCardHost />
    </>,
  );
  return onWatch;
}

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useAuthStore.setState({ user: { id: "me", email: "", username: "noah" } });
  useChatStore.setState({
    servers: [{ id: "s1", name: "flux", ownerId: "me", createdAt: "", role: "owner" }],
    activeServerId: "s1", members: MEMBERS, onlineUsers: new Set(["me", "bob"]), userStatuses: {}, userActivities: {},
  });
  useVoiceStore.setState({ ...voiceInitial, localIdentity: "me", participantVolumes: {} }, true);
});

afterEach(() => {
  act(() => closeProfileCard());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("the stage", () => {
  it.each([[1, "112px"], [3, "96px"], [6, "80px"], [12, "64px"]] as const)("draws %i faces without cards, at %s", (n, size) => {
    stage(Array.from({ length: n }, (_, i) => person(i === 0 ? "me" : `p${i}`)));
    expect(container.querySelectorAll(".call-face")).toHaveLength(n);
    expect(new Set(faceSizes())).toEqual(new Set([size]));
    expect(container.querySelector(".call-tile")).toBeNull();
  });

  it("marks mute and deafen as a disc on the face, with who did it, and yours in the danger color", () => {
    stage([
      person("me", { isMuted: true }),
      person("bob", { isMuted: true }),
      person("cat", { isMuted: true, isDeafened: true }),
      person("dan", { isMuted: true, moderated: true }),
    ]);
    const mark = (userId: string) => face(userId).querySelector(".call-face-avatar .call-face-mark.call-face-state");
    expect(mark("bob")?.getAttribute("aria-label")).toBe("Muted");
    expect(mark("cat")?.getAttribute("aria-label")).toBe("Deafened");
    expect(mark("dan")?.getAttribute("aria-label")).toBe("Muted by a moderator");
    // Yours is the one the stylesheet turns red.
    expect(face("me").hasAttribute("data-self")).toBe(true);
    expect(face("bob").hasAttribute("data-self")).toBe(false);
    expect(mark("me")?.getAttribute("aria-label")).toBe("Muted");
  });

  it("rings everyone in the room as they speak, but not someone still connecting", () => {
    stage([person("me"), person("bob"), person("dan", { connecting: true })]);
    expect(face("bob").querySelector(".ui-avatar-ring")).not.toBeNull();
    expect(face("dan").querySelector(".ui-avatar-ring")).toBeNull();
  });

  it("dims someone still connecting and says so, with no volume yet", () => {
    stage([person("me"), person("dan", { connecting: true })]);
    expect(face("dan").hasAttribute("data-connecting")).toBe(true);
    expect(face("dan").querySelector(".call-face-note")?.textContent).toBe("Connecting");
    expect(face("dan").querySelector("button.call-face-button")).toBeNull();
  });
});

describe("a face's volume (it was on the tile)", () => {
  it("opens under the face on a click, and sets how loud you hear them", () => {
    const setParticipantVolume = vi.fn();
    useVoiceStore.setState({ setParticipantVolume });
    stage([person("me"), person("bob")]);
    expect(faceButton("bob").getAttribute("aria-label")).toBe("Volume for bob");
    act(() => faceButton("bob").click());
    expect(volumePanel()?.getAttribute("aria-label")).toBe("Volume for bob");
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("true");
    const slider = volumePanel()!.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(slider.value).toBe("100");
    act(() => {
      slider.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
    });
    expect(setParticipantVolume).toHaveBeenLastCalledWith("bob", 0.95);
    // A second click on the face closes it.
    act(() => faceButton("bob").click());
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("false");
  });

  it("opens at the pointer on a right-click, as in the sidebar", () => {
    stage([person("me"), person("bob")]);
    act(() => {
      faceButton("bob").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 300, clientY: 200 }));
    });
    expect(volumePanel()?.getAttribute("aria-label")).toBe("Volume for bob");
  });

  it("never shows a percentage beside the name, at any volume", () => {
    useVoiceStore.setState({ participantVolumes: { bob: 0.6, cat: 1, dan: 0 } });
    stage([person("me"), person("bob"), person("cat"), person("dan")]);
    const stageText = container.querySelector(".call-stage")!.textContent ?? "";
    expect(stageText).not.toMatch(/%/);
    act(() => useVoiceStore.setState({ participantVolumes: { bob: 2 } }));
    expect(container.querySelector(".call-stage")!.textContent).not.toMatch(/%/);
    expect(container.querySelector(".call-face-volume")).toBeNull();
    expect(face("bob").querySelector(".call-face-name")?.textContent).toBe("bob");
  });

  it("is never offered for yourself", () => {
    stage([person("me"), person("bob")]);
    // Your face is only your face; your name opens your card.
    expect(face("me").querySelector("button.call-face-button")).toBeNull();
    expect(nameButton("me").getAttribute("aria-label")).toBe("noah's profile");
  });
});

describe("pointing at someone opens their volume, never their card", () => {
  it("opens the volume after a short rest on the face, and not the card", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")]);
    point(null, faceButton("bob"));
    act(() => vi.advanceTimersByTime(VOLUME_OPEN_MS - 10));
    expect(volumePanel()).toBeNull();
    act(() => vi.advanceTimersByTime(20));
    expect(volumePanel()?.getAttribute("aria-label")).toBe("Volume for bob");
    // It leaves focus where it was: pointing never moves it.
    expect(document.activeElement === document.body).toBe(true);
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
    expect(useProfileCard.getState().open).toBeNull();
    expect(card()).toBeNull();
  });

  it("opens from the name too, and stays while the pointer travels into it", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")]);
    point(null, nameButton("bob"));
    act(() => vi.advanceTimersByTime(VOLUME_OPEN_MS + 10));
    const panel = volumePanel()!;
    expect(panel).not.toBeNull();
    // Off the person, across the gap, into the volume: it stays.
    point(nameButton("bob"), null);
    act(() => vi.advanceTimersByTime(VOLUME_CLOSE_MS / 2));
    point(null, panel);
    act(() => vi.advanceTimersByTime(VOLUME_CLOSE_MS * 3));
    expect(volumePanel()).not.toBeNull();
    // Out of both: it goes after a moment.
    point(panel, null);
    act(() => vi.advanceTimersByTime(VOLUME_CLOSE_MS - 20));
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("true");
    act(() => vi.advanceTimersByTime(40));
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("false");
  });

  it("doesn't come up from Watch under the name, only from the face", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")], { sharers: ["bob"] });
    const watch = face("bob").querySelector<HTMLElement>(".call-face-watch")!;
    point(null, watch);
    act(() => vi.advanceTimersByTime(VOLUME_OPEN_MS * 3));
    expect(volumePanel()).toBeNull();
    point(watch, faceButton("bob"));
    act(() => vi.advanceTimersByTime(VOLUME_OPEN_MS + 10));
    expect(volumePanel()?.getAttribute("aria-label")).toBe("Volume for bob");
  });

  it("stays open once pressed in, so a slider being dragged out of it isn't lost", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")]);
    point(null, faceButton("bob"));
    act(() => vi.advanceTimersByTime(VOLUME_OPEN_MS + 10));
    const panel = volumePanel()!;
    point(faceButton("bob"), panel);
    act(() => { panel.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    point(panel, null);
    act(() => vi.advanceTimersByTime(VOLUME_CLOSE_MS * 3));
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("true");
  });

  it("shows nothing for your own face or someone still connecting", () => {
    vi.useFakeTimers();
    stage([person("me"), person("dan", { connecting: true })]);
    for (const id of ["me", "dan"]) {
      point(null, face(id).querySelector(".call-face-button"));
      act(() => vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
      point(face(id).querySelector(".call-face-button"), null);
    }
    expect(volumePanel()).toBeNull();
    expect(useProfileCard.getState().open).toBeNull();
    expect(face("me").querySelector("button.call-face-button")).toBeNull();
  });

  it("opens from the keyboard: focus and Enter (a click) put focus on the slider", () => {
    stage([person("me"), person("bob")]);
    act(() => faceButton("bob").focus());
    act(() => { faceButton("bob").dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 0 })); });
    expect(volumePanel()).not.toBeNull();
    expect((document.activeElement as HTMLInputElement | null)?.getAttribute("aria-label")).toBe("Volume for bob");
  });
});

describe("a face's profile card", () => {
  it("opens from a click on the name, beside the face, and a second click closes it", () => {
    stage([person("me"), person("bob")]);
    act(() => nameButton("bob").click());
    const { open, pinned } = useProfileCard.getState();
    expect([open?.userId, pinned]).toEqual(["bob", true]);
    // It hangs beside the face.
    expect(open?.anchor === faceButton("bob")).toBe(true);
    expect(card()).not.toBeNull();
    act(() => nameButton("bob").click());
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("opens for yourself from your name too", () => {
    stage([person("me"), person("bob")]);
    act(() => nameButton("me").click());
    expect(useProfileCard.getState()).toMatchObject({ open: { userId: "me" }, pinned: true });
  });

  it("gives way to the volume when the face is clicked, and the volume to the card when the name is", () => {
    stage([person("me"), person("bob")]);
    act(() => nameButton("bob").click());
    expect(useProfileCard.getState().open?.userId).toBe("bob");
    act(() => faceButton("bob").click());
    expect(useProfileCard.getState().open).toBeNull();
    expect(volumePanel()).not.toBeNull();
    act(() => nameButton("bob").click());
    expect(useProfileCard.getState().open?.userId).toBe("bob");
    expect(faceButton("bob").getAttribute("aria-expanded")).toBe("false");
  });
});

describe("streams on the stage", () => {
  it("announces a stream on its sharer's face, with Watch under their name", () => {
    const onWatch = stage([person("me"), person("bob"), person("cat")], { sharers: ["bob"] });
    expect(face("bob").querySelector(".call-face-stream")?.getAttribute("aria-label")).toBe("Sharing screen");
    const watch = face("bob").querySelector<HTMLButtonElement>("button.call-face-watch")!;
    expect([watch.textContent, watch.getAttribute("aria-label")]).toEqual(["Watch", "Watch bob's screen"]);
    act(() => watch.click());
    expect(onWatch).toHaveBeenCalledWith("bob");
    expect(face("cat").querySelector(".call-face-stream, .call-face-watch")).toBeNull();
  });

  it("keeps every face on the stage at its size: a stream never takes it over", () => {
    stage([person("me"), person("bob"), person("cat"), person("dan")], { sharers: ["bob", "cat"], watched: "bob" });
    expect(container.querySelector(".call-stage")).not.toBeNull();
    expect(container.querySelectorAll(".call-stage .call-face")).toHaveLength(4);
    expect(new Set(faceSizes())).toEqual(new Set(["96px"]));
    expect(container.querySelector(".stream-tile, video, .call-stage-strip")).toBeNull();
    // bob's is watched: nothing to offer there; cat's has Watch.
    expect(face("bob").querySelector(".call-face-watch")).toBeNull();
    expect(face("cat").querySelector(".call-face-watch")?.getAttribute("aria-label")).toBe("Watch cat's screen");
  });

  it("offers no Watch on your own face", () => {
    stage([person("me"), person("bob")], { sharers: ["me"] });
    expect(face("me").querySelector(".call-face-stream")).not.toBeNull();
    expect(face("me").querySelector(".call-face-watch")).toBeNull();
  });
});
