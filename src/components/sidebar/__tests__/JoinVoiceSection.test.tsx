import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Channel, MemberWithUser } from "@/types/shared.js";

const mocks = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/lib/api/index.js", () => ({ inviteToRoom: vi.fn(async () => {}) }));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: mocks.send } }));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { JoinVoiceSection } from "../JoinVoiceSection.js";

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
const selectChannel = vi.fn(async (_id: string) => {});
const joinVoiceChannel = vi.fn(async (_id: string) => {});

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

async function render() {
  await act(async () => root.render(
    <JoinVoiceSection
      serverId="srv"
      isOwnerOrAdmin={false}
      renamingRoomId={null}
      collapsedRooms={new Set()}
      onToggleRoomCollapse={() => {}}
      onRenameDone={() => {}}
      onOverlay={() => {}}
    />,
  ));
}

beforeEach(() => {
  selectChannel.mockClear();
  joinVoiceChannel.mockClear();
  mocks.send.mockClear();
  useCallTabRequest.setState({ tab: null });
  useAuthStore.setState({ user: { id: "me" } } as never);
  useChatStore.setState({
    channels: [room("r1", "Room 1"), room("r2", "Room 2"), room("r3", "Locked", { isLocked: true })],
    members: [member("trevor", "Trevor"), member("carol", "Carol"), member("dave", "Dave")],
    activeChannelId: null,
    selectChannel,
  });
  useVoiceStore.setState({
    connectedChannelId: "r1",
    joinVoiceChannel,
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
    const profile = document.body.querySelector(".ui-layer");
    expect(profile).not.toBeNull();
    await act(async () => click(profile!.querySelector("*") ?? profile!));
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
