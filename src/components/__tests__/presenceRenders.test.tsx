import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import type { Channel, MemberWithUser } from "@/types/shared.js";

// Who renders: every Avatar drawn, by name (rows and tiles draw one each, so a row or tile that
// renders shows here), and every render of the composer.
const counts = vi.hoisted(() => ({ avatars: new Map<string, number>(), composer: 0 }));
vi.mock("@/components/ui/index.js", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/components/ui/index.js")>();
  const Avatar = (props: ComponentProps<typeof real.Avatar>) => {
    counts.avatars.set(props.name, (counts.avatars.get(props.name) ?? 0) + 1);
    return <real.Avatar {...props} />;
  };
  return { ...real, Avatar };
});
vi.mock("@/components/chat/Composer.js", () => ({
  Composer: () => {
    counts.composer++;
    return null;
  },
}));
vi.mock("@/lib/api/index.js", () => ({ inviteToRoom: vi.fn(async () => {}), getFileUrl: () => "" }));
vi.mock("@/lib/ws.js", () => ({ gateway: { on: vi.fn(), onConnect: vi.fn(), send: vi.fn(), getStatus: () => "open", onStatus: () => () => {} } }));

import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { JoinVoiceSection } from "@/components/sidebar/JoinVoiceSection.js";
import { VoiceParticipantGrid, type CallParticipant } from "@/components/voice/VoiceParticipantGrid.js";
import { MessageInput } from "@/components/chat/MessageInput.js";
import { container, render, root, setupRender } from "@/test/render.js";

setupRender();

const room = (id: string, name: string) =>
  ({ id, serverId: "srv", name, type: "voice", bitrate: null, isRoom: true, creatorId: "someone" }) as Channel;
const member = (userId: string) => ({ userId, serverId: "srv", role: "member", joinedAt: "", username: userId, image: null }) as unknown as MemberWithUser;
const occupant = (userId: string) => ({ userId, username: userId });

const voiceInitial = useVoiceStore.getState();
const chatInitial = useChatStore.getState();
const authInitial = useAuthStore.getState();
const rendered = () => Object.fromEntries(counts.avatars);
const reset = () => {
  counts.avatars.clear();
  counts.composer = 0;
};

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  useAuthStore.setState({ user: { id: "me" } } as never);
  useChatStore.setState({
    activeChannelId: "general",
    channels: [{ id: "general", serverId: "srv", name: "general", type: "text" } as Channel, room("r1", "Room 1"), room("r2", "Late night")],
    members: ["me", "maya", "tim", "lee", "sam"].map(member),
    onlineUsers: new Set(["me", "maya", "tim"]),
    userStatuses: {},
  });
  useVoiceStore.setState({
    connectedChannelId: "r1",
    participants: ["me", "maya", "tim"].map((id) => ({ userId: id, username: id, isMuted: false, isDeafened: false })),
    channelParticipants: { r1: ["me", "maya", "tim"].map(occupant), r2: [occupant("sam")] },
    speakingUserIds: new Set(),
  });
  reset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  useVoiceStore.setState(voiceInitial, true);
  useChatStore.setState(chatInitial, true);
  useAuthStore.setState(authInitial, true);
});

function renderRooms() {
  render(
    <JoinVoiceSection
      serverId="srv"
      isOwnerOrAdmin={false}
      renamingRoomId={null}
      collapsedRooms={new Set()}
      onToggleRoomCollapse={() => {}}
      onRenameDone={() => {}}
      onOverlay={() => {}}
    />,
  );
}

describe("the sidebar's rooms", () => {
  it("render only the person who came in, not everyone else in either room", () => {
    renderRooms();
    expect(Object.keys(rendered()).sort()).toEqual(["maya", "me", "sam", "tim"]);
    reset();
    act(() => useVoiceStore.setState((s) => ({ channelParticipants: { ...s.channelParticipants, r1: ["me", "maya", "tim", "lee"].map(occupant) } })));
    // Lee's row mounts (and settles as it glides in); nobody else's renders.
    expect(Object.keys(rendered())).toEqual(["lee"]);
  });

  it("render only the person who starts speaking", () => {
    renderRooms();
    reset();
    act(() => useVoiceStore.setState({ speakingUserIds: new Set(["maya"]) }));
    expect(rendered()).toEqual({ maya: 1 });
  });

  it("follow nobody's presence: someone going idle or coming online renders no row", () => {
    renderRooms();
    reset();
    act(() => useChatStore.setState({ userStatuses: { maya: "idle" } }));
    act(() => useChatStore.setState({ onlineUsers: new Set(["me", "maya", "tim", "sam"]) }));
    expect(rendered()).toEqual({});
  });
});

describe("the call's tiles", () => {
  const people = (mutedTim = false): CallParticipant[] => ["me", "maya", "tim"].map((id) => ({
    userId: id, username: id, isMuted: id === "tim" && mutedTim, isDeafened: false,
  }));
  const grid = (participants: CallParticipant[]) => (
    <VoiceParticipantGrid participants={participants} members={useChatStore.getState().members} screenSharerIds={new Set()} onWatch={onWatch} />
  );
  const onWatch = vi.fn();

  it("render only the tile whose person changed", () => {
    render(grid(people()));
    expect(Object.keys(rendered()).sort()).toEqual(["maya", "me", "tim"]);
    reset();
    act(() => root.render(grid(people(true))));
    expect(rendered()).toEqual({ tim: 1 });
    reset();
    act(() => useVoiceStore.setState({ participantVolumes: { maya: 0.5 } }));
    expect(rendered()).toEqual({ maya: 1 });
  });
});

describe("the composer", () => {
  it("doesn't render for anyone's presence", () => {
    render(<MessageInput />);
    expect(counts.composer).toBe(1);
    reset();
    act(() => useChatStore.setState({ userStatuses: { maya: "dnd" } }));
    act(() => useChatStore.setState({ onlineUsers: new Set(["me"]) }));
    expect(counts.composer).toBe(0);
    expect(container).toBeTruthy();
  });
});
