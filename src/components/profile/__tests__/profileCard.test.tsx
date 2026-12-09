import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import type { MemberWithUser } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/index.js")>()),
  setMemberNickname: vi.fn(async (_server: string, _user: string, nickname: string | null) => ({ nickname })),
  updateMemberRole: vi.fn(async () => undefined),
  removeMember: vi.fn(async () => undefined),
  getDMChannels: vi.fn(async () => []),
}));
vi.mock("@/lib/ws.js", () => ({
  gateway: { send: vi.fn(() => true), on: vi.fn(() => () => {}), onConnect: vi.fn(() => () => {}), getStatus: () => "open", onStatus: () => () => {} },
}));

import * as api from "@/lib/api/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/store.js";
import { useUIStore } from "@/stores/ui.js";
import { ProfileCardHost } from "../ProfileCardHost.js";
import {
  HOVER_CLOSE_MS, HOVER_OPEN_MS, closeProfileCard, holdProfile, hoverProfile, leaveProfile, profileTrigger, toggleProfile, useProfileCard,
} from "../cardStore.js";
import { container, render, root, setupRender } from "@/test/render.js";

setupRender();

const member = (userId: string, username: string, extra: Partial<MemberWithUser> = {}): MemberWithUser => ({
  userId, serverId: "s1", role: "member", joinedAt: "2026-12-01T10:00:00Z", username, image: null, bannerCss: null, ...extra,
});
const MEMBERS = [
  member("u0", "noah", { role: "owner" }),
  member("u1", "tim", { nickname: "Tim the Builder", bannerCss: "data:image/png;base64,AAAA" }),
  member("u2", "maya", { role: "admin", nickname: "Maya R." }),
];

const card = () => document.querySelector<HTMLElement>(".profile-card");
const text = (selector: string) => card()?.querySelector(selector)?.textContent ?? null;
const button = (root: ParentNode, label: string) =>
  [...root.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label || b.getAttribute("aria-label") === label)!;
const menuItems = () => [...document.querySelectorAll('[role="menuitem"], [role="menuitemcheckbox"]')].map((el) => el.textContent);

/** An avatar to point at, as the app's spread profileTrigger on. */
function Face({ userId, scope = "server" as const }: { userId: string; scope?: "server" | "account" }) {
  return <button type="button" data-face={userId} {...profileTrigger(userId, scope)}>{userId}</button>;
}
const face = (userId: string) => container.querySelector<HTMLElement>(`[data-face="${userId}"]`)!;

/** Pointing, as React hears it: it makes pointer enter and leave from pointerover and pointerout. */
function point(from: Element | null, to: Element | null) {
  act(() => {
    if (from) from.dispatchEvent(new MouseEvent("pointerout", { bubbles: true, relatedTarget: to }));
    if (to) to.dispatchEvent(new MouseEvent("pointerover", { bubbles: true, relatedTarget: from }));
  });
}

function show(...ids: string[]) {
  render(<>{ids.map((id) => <Face key={id} userId={id} />)}<ProfileCardHost /></>);
}

beforeEach(() => {
  useAuthStore.setState({ user: { id: "u0", email: "", username: "noah" } });
  useChatStore.setState({
    servers: [{ id: "s1", name: "flux", ownerId: "u0", createdAt: "", role: "owner" }],
    activeServerId: "s1", members: MEMBERS, onlineUsers: new Set(["u1"]), userStatuses: { u1: "online" }, userActivities: {},
  });
  useDMStore.setState({ showingDMs: false });
  vi.clearAllMocks();
});

afterEach(() => {
  act(() => closeProfileCard());
  vi.useRealTimers();
});

describe("pointing at an avatar", () => {
  it("opens the card after a short rest, never at once, and leaving closes it", () => {
    vi.useFakeTimers();
    show("u1");
    point(null, face("u1"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS - 50));
    expect(card()).toBeNull();
    act(() => vi.advanceTimersByTime(60));
    expect(text(".profile-card-name")).toBe("Tim the Builder");
    // It never takes focus: whatever had it keeps it.
    expect(card()!.contains(document.activeElement)).toBe(false);

    point(face("u1"), null);
    act(() => vi.advanceTimersByTime(HOVER_CLOSE_MS - 50));
    expect(card()).not.toBeNull();
    act(() => vi.advanceTimersByTime(60));
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("passing over an avatar on the way somewhere opens nothing", () => {
    vi.useFakeTimers();
    show("u1");
    point(null, face("u1"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS / 2));
    point(face("u1"), null);
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
    expect(card()).toBeNull();
  });

  it("stays open while the pointer crosses into the card, and closes once it leaves that too", () => {
    vi.useFakeTimers();
    show("u1");
    point(null, face("u1"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS));
    point(face("u1"), card());
    act(() => vi.advanceTimersByTime(HOVER_CLOSE_MS * 3));
    expect(card()).not.toBeNull();
    point(card(), null);
    act(() => vi.advanceTimersByTime(HOVER_CLOSE_MS));
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("switches at once to the next avatar while a card is open, with no second wait", () => {
    vi.useFakeTimers();
    show("u1", "u2");
    point(null, face("u1"));
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS));
    point(face("u1"), face("u2"));
    expect(text(".profile-card-name")).toBe("Maya R.");
  });

  it("doesn't open over a menu or picker the avatar isn't in", () => {
    vi.useFakeTimers();
    const layer = document.createElement("div");
    layer.className = "ui-layer";
    layer.dataset.uiLayer = "dropdown";
    document.body.appendChild(layer);
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    hoverProfile({ userId: "u1", anchor, scope: "server" });
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
    expect(useProfileCard.getState().open).toBeNull();
    // An avatar inside that layer (a pinned message in the pins) opens its card.
    layer.appendChild(anchor);
    hoverProfile({ userId: "u1", anchor, scope: "server" });
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS));
    expect(useProfileCard.getState().open?.userId).toBe("u1");
    layer.remove();
    anchor.remove();
  });
});

describe("clicking an avatar", () => {
  it("pins the card open: leaving keeps it, and a second click closes it", () => {
    vi.useFakeTimers();
    show("u1");
    act(() => face("u1").click());
    expect(text(".profile-card-name")).toBe("Tim the Builder");
    expect(useProfileCard.getState().pinned).toBe(true);
    point(face("u1"), null);
    act(() => vi.advanceTimersByTime(HOVER_CLOSE_MS * 5));
    expect(card()).not.toBeNull();
    // Pointing at someone else leaves a pinned card where it is.
    hoverProfile({ userId: "u2", anchor: face("u1"), scope: "server" });
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS * 2));
    expect(text(".profile-card-name")).toBe("Tim the Builder");
    act(() => face("u1").click());
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("pins a card opened by pointing, once it is clicked or used", () => {
    vi.useFakeTimers();
    show("u1");
    hoverProfile({ userId: "u1", anchor: face("u1"), scope: "server" });
    act(() => vi.advanceTimersByTime(HOVER_OPEN_MS));
    holdProfile();
    act(() => card()!.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })));
    leaveProfile();
    act(() => vi.advanceTimersByTime(HOVER_CLOSE_MS * 3));
    expect(useProfileCard.getState()).toMatchObject({ pinned: true, open: { userId: "u1" } });
  });

  it("closes once its avatar is gone", () => {
    vi.useFakeTimers();
    show("u1");
    act(() => face("u1").click());
    // The list it was in re-rendered without it.
    act(() => root.render(<ProfileCardHost />));
    act(() => vi.advanceTimersByTime(400));
    expect(useProfileCard.getState().open).toBeNull();
  });
});

describe("the card", () => {
  it("shows the header, the nickname with the username under it, the status and since when they're a member", () => {
    show("u1");
    act(() => face("u1").click());
    expect(card()!.querySelector<HTMLElement>(".profile-card-banner")!.style.backgroundImage).toContain("data:image/png;base64,AAAA");
    expect(text(".profile-card-name")).toBe("Tim the Builder");
    expect(text(".profile-card-username")).toBe("tim");
    expect(text(".profile-card-status")).toBe("Online");
    expect(text(".profile-card-fact-value")).toBe("Dec 1, 2026");
    expect(document.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Tim the Builder's profile");
  });

  it("says a username once when there is no nickname, with a band for a missing header and the role", () => {
    useChatStore.setState({ members: [...MEMBERS, member("u3", "jordan", { role: "admin" })] });
    show("u3");
    act(() => face("u3").click());
    expect(text(".profile-card-name")).toBe("jordan");
    expect(text(".profile-card-username")).toBeNull();
    expect(text(".ui-badge")).toBe("Admin");
    expect(card()!.querySelector(".profile-card-banner")!.hasAttribute("data-empty")).toBe(true);
  });

  it("keeps the account's own name, and nothing of the server, where direct messages show it", () => {
    render(<><Face userId="u1" scope="account" /><ProfileCardHost /></>);
    act(() => face("u1").click());
    expect(text(".profile-card-name")).toBe("tim");
    expect(text(".profile-card-username")).toBeNull();
    expect(text(".profile-card-fact")).toBeNull();
    expect(card()!.querySelector('[aria-label="More"]')).toBeNull();
  });

  it("offers Message, which opens a conversation with them", () => {
    const openDM = vi.fn();
    useDMStore.setState({ openDM, showDMs: vi.fn() } as never);
    show("u1");
    act(() => face("u1").click());
    act(() => button(card()!, "Message").click());
    expect(openDM).toHaveBeenCalledWith("u1");
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("offers on your own Message yourself beside Edit profile, which opens your notes to yourself", () => {
    const openDM = vi.fn();
    useDMStore.setState({ openDM, showDMs: vi.fn() } as never);
    show("u0");
    act(() => face("u0").click());
    expect([...card()!.querySelectorAll(".profile-card-actions .ui-btn")].map((b) => b.textContent)).toEqual(["Message yourself", "Edit profile"]);
    act(() => button(card()!, "Message yourself").click());
    expect(openDM).toHaveBeenCalledWith("u0");
    expect(useProfileCard.getState().open).toBeNull();
  });

  it("offers your own Edit profile and your nickname, with your status to switch", () => {
    show("u0");
    act(() => face("u0").click());
    expect(card()!.querySelector('[aria-label="Status"]')).not.toBeNull();
    act(() => button(card()!, "More").click());
    expect(menuItems()).toEqual(["Change nickname"]);
    act(() => button(card()!, "Edit profile").click());
    expect(useUIStore.getState()).toMatchObject({ settingsOpen: true, settingsPage: "profile" });
    act(() => useUIStore.getState().closeSettings());
  });

  it("gives an admin's actions by the server's rules: the owner on anyone, an admin on members only", () => {
    show("u1", "u2");
    act(() => face("u2").click());
    act(() => button(card()!, "More").click());
    expect(menuItems()).toEqual(["Change nickname", "Remove admin", "Remove from server"]);
    act(() => closeProfileCard());

    // Maya, an admin, looks at Tim (a member) and at Noah (the owner).
    useAuthStore.setState({ user: { id: "u2", email: "", username: "maya" } });
    useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "u0", createdAt: "", role: "admin" }] });
    act(() => face("u1").click());
    act(() => button(card()!, "More").click());
    expect(menuItems()).toEqual(["Change nickname", "Make admin", "Remove from server"]);
    act(() => closeProfileCard());

    // A member gets no menu on anyone else's card.
    useAuthStore.setState({ user: { id: "u1", email: "", username: "tim" } });
    useChatStore.setState({ servers: [{ id: "s1", name: "flux", ownerId: "u0", createdAt: "", role: "member" }] });
    act(() => face("u2").click());
    expect(card()!.querySelector('[aria-label="More"]')).toBeNull();
  });

  it("server mutes someone in a call from their card", async () => {
    const { useVoiceStore } = await import("@/stores/voice/index.js");
    const setVoiceModeration = vi.spyOn(api, "setVoiceModeration").mockResolvedValue(undefined);
    useVoiceStore.setState({ channelParticipants: { r1: [{ userId: "u1", username: "tim" }] } });
    show("u1");
    act(() => face("u1").click());
    act(() => button(card()!, "More").click());
    expect(menuItems()).toEqual(["Change nickname", "Make admin", "Server mute", "Server deafen", "Remove from server"]);
    const mute = [...document.querySelectorAll<HTMLElement>('[role="menuitemcheckbox"], [role="menuitem"]')].find((el) => el.textContent === "Server mute")!;
    act(() => mute.click());
    expect(setVoiceModeration).toHaveBeenCalledWith("s1", "u1", { muted: true, deafened: false });
    useVoiceStore.setState({ channelParticipants: {} });
  });
});

describe("Change nickname, from the card", () => {
  async function openDialog(userId: string) {
    show(userId);
    act(() => face(userId).click());
    act(() => button(card()!, "More").click());
    const item = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((el) => el.textContent === "Change nickname")!;
    await act(async () => item.click());
    const dialog = [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((d) => d.textContent?.includes("Change nickname"))!;
    const field = dialog.querySelector<HTMLInputElement>("input")!;
    return { dialog, field };
  }
  const enter = (field: HTMLInputElement, value: string) => act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("starts from their nickname, refuses one the server would, and saves it trimmed for everyone", async () => {
    const { dialog, field } = await openDialog("u1");
    expect(field.value).toBe("Tim the Builder");
    expect(field.placeholder).toBe("tim");
    expect(dialog.textContent).toContain("Everyone in flux sees it instead of tim.");

    enter(field, "x".repeat(33));
    await act(async () => button(dialog, "Save").click());
    expect(dialog.querySelector('[role="alert"]')?.textContent).toBe("Nickname must be at most 32 characters");
    expect(api.setMemberNickname).not.toHaveBeenCalled();

    enter(field, "  Timothy  ");
    await act(async () => button(dialog, "Save").click());
    expect(api.setMemberNickname).toHaveBeenCalledWith("s1", "u1", "Timothy");
    expect(useChatStore.getState().members.find((m) => m.userId === "u1")?.nickname).toBe("Timothy");
  });

  it("goes back to the username with Reset nickname", async () => {
    const { dialog } = await openDialog("u2");
    await act(async () => button(dialog, "Reset nickname").click());
    expect(api.setMemberNickname).toHaveBeenCalledWith("s1", "u2", null);
    expect(useChatStore.getState().members.find((m) => m.userId === "u2")?.nickname).toBeNull();
  });
});

describe("toggleProfile", () => {
  it("opens a different person's card at once even when one is pinned", () => {
    show("u1", "u2");
    toggleProfile({ userId: "u1", anchor: face("u1"), scope: "server" });
    act(() => toggleProfile({ userId: "u2", anchor: face("u2"), scope: "server" }));
    expect(useProfileCard.getState()).toMatchObject({ pinned: true, open: { userId: "u2" } });
  });
});
