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

function stage(participants: CallParticipant[], { sharers = [] as string[], onWatch = vi.fn(), stream = undefined as string | undefined } = {}) {
  const sharing = stream ? { participantId: stream, identity: stream, username: stream } : undefined;
  render(
    <>
      <VoiceStage participants={participants} members={MEMBERS} screenSharerIds={new Set(sharers)} onWatch={onWatch} stream={sharing} />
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
    expect(faceButton("dan").getAttribute("aria-label")).toBe("dan's profile");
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

  it("keeps a changed volume in sight beside the name", () => {
    useVoiceStore.setState({ participantVolumes: { bob: 0.6, cat: 1 } });
    stage([person("me"), person("bob"), person("cat")]);
    expect(face("bob").querySelector(".call-face-volume")?.textContent).toBe("60%");
    expect(face("cat").querySelector(".call-face-volume")).toBeNull();
    act(() => useVoiceStore.setState({ participantVolumes: { bob: 0 } }));
    expect(face("bob").querySelector(".call-face-volume")?.textContent).toBe("0%");
  });

  it("is never offered for yourself", () => {
    stage([person("me"), person("bob")]);
    expect(faceButton("me").getAttribute("aria-label")).toBe("noah's profile");
    expect(faceButton("me").hasAttribute("aria-haspopup")).toBe(false);
  });
});

describe("a face's profile card (it was on the tile's avatar)", () => {
  it("opens when you point at the face, beside it", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")]);
    point(null, faceButton("bob"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS + 10));
    expect(card()).not.toBeNull();
    // Compared by hand: a failed match on a DOM element prints the element's whole React tree.
    const { open, pinned } = useProfileCard.getState();
    expect([open?.userId, open?.side, pinned]).toEqual(["bob", "right", false]);
    expect(open?.anchor === faceButton("bob")).toBe(true);
  });

  it("pins from a click on the name, and a second click closes it", () => {
    stage([person("me"), person("bob")]);
    act(() => nameButton("bob").click());
    const { open, pinned } = useProfileCard.getState();
    expect([open?.userId, pinned]).toEqual(["bob", true]);
    // It hangs beside the face, as when the face opened it.
    expect(open?.anchor === faceButton("bob")).toBe(true);
    expect(card()).not.toBeNull();
    act(() => nameButton("bob").click());
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("pins from a click on your own face, which has no volume", () => {
    stage([person("me"), person("bob")]);
    act(() => faceButton("me").click());
    expect(useProfileCard.getState()).toMatchObject({ open: { userId: "me" }, pinned: true });
  });

  it("gives way to the volume when the face is clicked", () => {
    vi.useFakeTimers();
    stage([person("me"), person("bob")]);
    point(null, faceButton("bob"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS + 10));
    expect(useProfileCard.getState().open?.userId).toBe("bob");
    act(() => faceButton("bob").click());
    expect(useProfileCard.getState().open).toBeNull();
    expect(volumePanel()).not.toBeNull();
  });
});

describe("streams on the stage", () => {
  it("puts a sharer's stream on the stage from the screen mark on their face", () => {
    const onWatch = stage([person("me"), person("bob"), person("cat")], { sharers: ["bob"] });
    const mark = face("bob").querySelector<HTMLButtonElement>("button.call-face-stream")!;
    expect(mark.getAttribute("aria-label")).toBe("Watch bob's screen");
    act(() => mark.click());
    expect(onWatch).toHaveBeenCalledWith("bob");
    expect(face("cat").querySelector(".call-face-stream")).toBeNull();
  });

  it("shows the stream with the faces in a strip of 40px under it", () => {
    stage([person("me"), person("bob"), person("cat"), person("dan")], { sharers: ["bob", "cat"], stream: "bob" });
    expect(container.querySelector(".call-stage-stream .stream-tile.pinned")).not.toBeNull();
    const strip = container.querySelector(".call-stage-strip")!;
    expect(strip.querySelectorAll(".call-face")).toHaveLength(4);
    expect(new Set(faceSizes())).toEqual(new Set(["40px"]));
    expect(container.querySelector(".call-stage")).toBeNull();
    // bob's stream is the one showing: his mark only says so; cat's shows hers.
    expect(face("bob").querySelector(".call-face-stream")?.tagName).toBe("SPAN");
    expect(face("bob").querySelector(".call-face-stream")?.getAttribute("aria-label")).toBe("Sharing screen");
    expect(face("cat").querySelector(".call-face-stream")?.getAttribute("aria-label")).toBe("Watch cat's screen");
  });
});
