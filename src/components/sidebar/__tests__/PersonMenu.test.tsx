import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Channel, MemberWithUser } from "@/types/shared.js";

vi.mock("@/lib/api/index.js", () => ({ inviteToRoom: vi.fn(async () => {}), moveUserToRoom: vi.fn(async () => {}) }));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn() } }));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { JoinVoiceSection } from "../JoinVoiceSection.js";
import { ChannelSidebarMenus, type SidebarOverlay } from "../ChannelSidebarMenus.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const room = (id: string, name: string) =>
  ({ id, serverId: "srv", name, type: "voice", bitrate: null, isRoom: true, creatorId: "someone" }) as Channel;
const member = (userId: string, username: string) =>
  ({ userId, serverId: "srv", role: "member", joinedAt: "", username, image: null }) as unknown as MemberWithUser;

const voiceInitial = useVoiceStore.getState();
const chatInitial = useChatStore.getState();
const authInitial = useAuthStore.getState();

let container: HTMLDivElement;
let root: Root;
let overlay: SidebarOverlay | null = null;
const setParticipantVolume = vi.fn();

const person = (name: string) =>
  [...container.querySelectorAll<HTMLElement>(".voice-user-name")].find((el) => el.textContent === name)!.closest("button")!;

function Harness({ admin }: { admin: boolean }) {
  return (
    <JoinVoiceSection
        serverId="srv"
        isOwnerOrAdmin={admin}
        renamingRoomId={null}
        collapsedRooms={new Set()}
        onToggleRoomCollapse={() => {}}
        onRenameDone={() => {}}
      onOverlay={(next) => { overlay = next; }}
    />
  );
}

async function rightClick(name: string, admin = false) {
  await act(async () => root.render(<Harness admin={admin} />));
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
  setParticipantVolume.mockClear();
  useAuthStore.setState({ user: { id: "me" } } as never);
  useChatStore.setState({
    channels: [room("r1", "Room 1"), room("r2", "Room 2")],
    members: [member("me", "Me"), member("trevor", "Trevor"), member("carol", "Carol")],
    activeChannelId: null,
  });
  useVoiceStore.setState({
    connectedChannelId: "r1",
    participantVolumes: { trevor: 0.5 },
    setParticipantVolume,
    channelParticipants: {
      r1: [{ userId: "me", username: "Me" }, { userId: "trevor", username: "Trevor" }],
      r2: [{ userId: "carol", username: "Carol" }],
    },
  });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useVoiceStore.setState(voiceInitial, true);
  useChatStore.setState(chatInitial, true);
  useAuthStore.setState(authInitial, true);
});

describe("right-clicking someone in a room", () => {
  it("offers their volume in the room you're in", async () => {
    await rightClick("Trevor");
    expect(overlay).toMatchObject({ kind: "userMenu", userId: "trevor", username: "Trevor", roomId: "r1", x: 40, y: 50 });

    await showOverlay();
    const slider = document.body.querySelector<HTMLInputElement>('input[aria-label="Volume for Trevor"]');
    expect(slider).not.toBeNull();
    expect(document.body.textContent).toContain("50%");
    // No moving people for a member.
    expect(document.body.textContent).not.toContain("Move Trevor to");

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
    expect(document.body.textContent).toContain("Move Carol to");
    expect(document.body.textContent).toContain("Room 1");
  });

  it("gives an admin both: the volume and where to move them", async () => {
    await rightClick("Trevor", true);
    await showOverlay(true);
    expect(document.body.querySelector('[aria-label="Volume for Trevor"]')).not.toBeNull();
    expect(document.body.textContent).toContain("Move Trevor to");
  });
});
