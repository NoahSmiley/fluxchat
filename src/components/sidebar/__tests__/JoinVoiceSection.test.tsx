import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Channel, MemberWithUser } from "@/types/shared.js";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/api/index.js", () => ({
  inviteToRoom: vi.fn(async () => {}),
  moveUserToRoom: vi.fn(async () => {}),
  setVoiceModeration: vi.fn(async () => {}),
}));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: mocks.send } }));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { JoinVoiceSection } from "../JoinVoiceSection.js";
import { ChannelSidebarMenus, type SidebarOverlay } from "../ChannelSidebarMenus.js";
import { ProfileCardHost } from "@/components/profile/ProfileCardHost.js";
import { closeProfileCard } from "@/components/profile/cardStore.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const room = (id: string, name: string, extra: Partial<Channel> = {}) =>
  ({ id, serverId: "srv", name, type: "voice", bitrate: null, isRoom: true, creatorId: "someone", ...extra }) as Channel;
const member = (userId: string, username: string) =>
  ({ userId, serverId: "srv", role: "member", joinedAt: "", username, image: null }) as unknown as MemberWithUser;

const voiceInitial = useVoiceStore.getState();
const chatInitial = useChatStore.getState();
const authInitial = useAuthStore.getState();

let container: HTMLDivElement;
let root: Root;
let overlay: SidebarOverlay | null = null;
const selectChannel = vi.fn(async (_id: string) => {});
const joinVoiceChannel = vi.fn(async (_id: string) => {});
const setParticipantVolume = vi.fn();

/** The card of a room by its name. */
const card = (name: string) =>
  [...container.querySelectorAll<HTMLElement>(".voice-room-group")].find((el) => el.querySelector(".room-row-name")?.textContent === name)!;
const person = (name: string) =>
  [...container.querySelectorAll<HTMLElement>(".voice-user-name")].find((el) => el.textContent === name)!.closest("button")!;

/** A click as a mouse makes it: `detail` counts the clicks in a row. */
function click(el: Element, detail = 1) {
  el.dispatchEvent(new MouseEvent("click", { bubbles: true, detail }));
}
function doubleClick(el: Element) {
  click(el, 1);
  click(el, 2);
  el.dispatchEvent(new MouseEvent("dblclick", { bubbles: true, detail: 2 }));
}

async function render(admin = false) {
  await act(async () => root.render(
    <>
      <JoinVoiceSection
        serverId="srv"
        isOwnerOrAdmin={admin}
        renamingRoomId={null}
        collapsedRooms={new Set()}
        onToggleRoomCollapse={() => {}}
        onRenameDone={() => {}}
        onOverlay={(next) => { overlay = next; }}
      />
      {/* The app's one profile card, as MainLayout mounts it. */}
      <ProfileCardHost />
    </>,
  ));
}

async function rightClick(name: string, admin = false) {
  await render(admin);
  await act(async () => {
    person(name).dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 40, clientY: 50 }));
  });
}

async function showOverlay(admin = false) {
  await act(async () => root.render(
    <ChannelSidebarMenus
      overlay={overlay}
      open={(next) => { overlay = next; }}
      serverId="srv"
      isOwnerOrAdmin={admin}
      collapsed={new Set()}
      onToggleCollapse={() => {}}
      collapsedRooms={new Set()}
      onToggleRoomCollapse={() => {}}
      onRenameRoom={() => {}}
    />,
  ));
}

beforeEach(() => {
  overlay = null;
  selectChannel.mockClear();
  joinVoiceChannel.mockClear();
  setParticipantVolume.mockClear();
  mocks.send.mockClear();
  useCallTabRequest.setState({ tab: null });
  useAuthStore.setState({ user: { id: "me" } } as never);
  useChatStore.setState({
    channels: [room("r1", "Room 1"), room("r2", "Room 2"), room("r3", "Locked", { isLocked: true })],
    members: [member("me", "Me"), member("trevor", "Trevor"), member("carol", "Carol"), member("dave", "Dave")],
    activeChannelId: null,
    selectChannel,
  });
  useVoiceStore.setState({
    connectedChannelId: "r1",
    joinVoiceChannel,
    participantVolumes: { trevor: 0.5 },
    setParticipantVolume,
    channelParticipants: {
      r1: [{ userId: "me", username: "Me" }, { userId: "trevor", username: "Trevor" }],
      r2: [{ userId: "carol", username: "Carol" }],
      r3: [{ userId: "dave", username: "Dave" }],
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => closeProfileCard());
  act(() => root.unmount());
  container.remove();
  useVoiceStore.setState(voiceInitial, true);
  useChatStore.setState(chatInitial, true);
  useAuthStore.setState(authInitial, true);
});

describe("a room's card", () => {
  it("opens the room you're in from anywhere on it, people included", async () => {
    await render();
    await act(async () => click(person("Trevor")));
    expect(selectChannel).toHaveBeenCalledWith("r1");
    expect(joinVoiceChannel).not.toHaveBeenCalled();
  });

  it("joins another room from its header, but never from a person in it", async () => {
    await render();
    await act(async () => click(person("Carol")));
    expect(joinVoiceChannel).not.toHaveBeenCalled();
    await act(async () => click(card("Room 2").querySelector(".room-row-main")!));
    expect(joinVoiceChannel).toHaveBeenCalledWith("r2");
  });

  it("ignores clicks inside a person's profile card", async () => {
    await render();
    await act(async () => click(person("Carol")));
    const profile = document.body.querySelector(".profile-card");
    expect(profile).not.toBeNull();
    expect(profile!.querySelector(".profile-card-name")?.textContent).toBe("Carol");
    await act(async () => click(profile!.querySelector(".profile-card-name")!));
    expect(joinVoiceChannel).not.toHaveBeenCalled();
    expect(selectChannel).not.toHaveBeenCalled();
  });

  it("opens on the Voice tab with one click", async () => {
    await render();
    await act(async () => click(card("Room 2").querySelector(".room-row-main")!));
    expect(joinVoiceChannel).toHaveBeenCalledWith("r2");
    expect(useCallTabRequest.getState().tab).toBe("voice");

    useCallTabRequest.setState({ tab: null });
    await act(async () => click(person("Trevor")));
    expect(selectChannel).toHaveBeenLastCalledWith("r1");
    expect(useCallTabRequest.getState().tab).toBe("voice");
  });

  it("joins once on a double click", async () => {
    await render();
    await act(async () => doubleClick(card("Room 2").querySelector(".room-row-main")!));
    expect(joinVoiceChannel.mock.calls.map(([id]) => id)).toEqual(["r2"]);
  });

  it("knocks once on a locked room, and asks for no tab", async () => {
    await render();
    await act(async () => doubleClick(card("Locked").querySelector(".room-row-main")!));
    expect(mocks.send.mock.calls.filter(([e]) => e.type === "room_knock")).toHaveLength(1);
    expect(joinVoiceChannel).not.toHaveBeenCalled();
    expect(useCallTabRequest.getState().tab).toBeNull();
  });
});

describe("right-clicking someone in a room", () => {
  it("offers their volume in the room you're in", async () => {
    await rightClick("Trevor");
    expect(overlay).toMatchObject({ kind: "userMenu", userId: "trevor", username: "Trevor", roomId: "r1", x: 40, y: 50 });

    await showOverlay();
    const slider = document.body.querySelector<HTMLInputElement>('input[aria-label="Volume for Trevor"]');
    expect(slider).not.toBeNull();
    expect(document.body.textContent).toContain("50%");
    // No moving or server muting people for a member.
    expect(document.body.textContent).not.toContain("Move to");
    expect(document.body.textContent).not.toContain("Server mute");

    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(slider, "55");
      slider!.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(setParticipantVolume).toHaveBeenCalledWith("trevor", 0.55);
  });

  it("shows the room's menu for yourself or someone in another room, unless you can move them", async () => {
    await rightClick("Me");
    expect(overlay).toMatchObject({ kind: "roomMenu", room: { id: "r1" } });
    await rightClick("Carol");
    expect(overlay).toMatchObject({ kind: "roomMenu", room: { id: "r2" } });

    await rightClick("Carol", true);
    expect(overlay).toMatchObject({ kind: "userMenu", userId: "carol", roomId: "r2" });
    await showOverlay(true);
    expect(document.body.querySelector('[aria-label="Volume for Carol"]')).toBeNull();
    // The label is fixed words; the list still names the person for screen readers.
    expect(document.body.textContent).toContain("Move to");
    expect(document.body.querySelector('[aria-label="Moderate Carol"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Room 1");
  });

  it("gives an admin both: the volume, server mute and deafen, and where to move them", async () => {
    await rightClick("Trevor", true);
    await showOverlay(true);
    expect(document.body.querySelector('[aria-label="Volume for Trevor"]')).not.toBeNull();
    const actions = document.body.querySelector('[aria-label="Moderate Trevor"]')?.textContent;
    expect(actions).toContain("Server mute");
    expect(actions).toContain("Server deafen");
    expect(actions).toContain("Move to");
  });
});
