import { describe, it, expect, vi, beforeEach } from "vitest";
import type { Room } from "livekit-client";
import type { WSServerEvent } from "@/types/shared.js";
import { FakeRoom } from "./voice-fakes.js";

const mocks = vi.hoisted(() => ({
  gatewayOn: vi.fn(),
  send: vi.fn(),
}));

vi.mock("livekit-client", async () => (await import("./voice-fakes.js")).fakeLiveKitModule());
vi.mock("@/lib/ws.js", () => ({ gateway: { send: mocks.send, on: mocks.gatewayOn, onConnect: vi.fn() } }));
vi.mock("@/lib/broadcast.js", () => ({ broadcastState: vi.fn(), onCommand: vi.fn(), isPopout: () => true }));
vi.mock("@/lib/debug.js", () => ({ dbg: vi.fn() }));
vi.mock("@/stores/auth.js", () => ({ useAuthStore: { getState: () => ({ user: { id: "me" } }) } }));
vi.mock("@/stores/spotify/store.js", () => ({ useSpotifyStore: { getState: () => ({ leaveSession: vi.fn() }) } }));

import { useVoiceStore } from "@/stores/voice/index.js";
import { syncParticipants, syncScreenSharers } from "@/stores/voice/participants.js";

const initialState = useVoiceStore.getState();
const handleGatewayEvent = mocks.gatewayOn.mock.calls[0][0] as (event: WSServerEvent) => void;

function voiceState(channelId: string, userIds: string[]) {
  handleGatewayEvent({ type: "voice_state", channelId, participants: userIds.map((userId) => ({ userId, username: userId })) });
}

function connectedRoom() {
  const room = new FakeRoom();
  useVoiceStore.setState({ room: room as unknown as Room, connectedChannelId: "ch1", localIdentity: "me" });
  return room;
}

beforeEach(() => {
  useVoiceStore.setState(initialState, true);
  mocks.send.mockClear();
});

describe("voice_state from the gateway", () => {
  it("records each channel's occupants", () => {
    voiceState("ch1", ["alice", "bob"]);
    voiceState("ch2", ["carol"]);
    voiceState("ch1", []);

    expect(useVoiceStore.getState().channelParticipants).toEqual({
      ch1: [],
      ch2: [{ userId: "carol", username: "carol" }],
    });
  });

  it("drops us from channels we are not connected to", () => {
    voiceState("ch1", ["me", "bob"]);
    expect(useVoiceStore.getState().channelParticipants.ch1.map((p) => p.userId)).toEqual(["bob"]);
  });

  it("keeps us in the channel we are connected to", () => {
    connectedRoom();
    voiceState("ch1", ["me", "bob"]);
    expect(useVoiceStore.getState().channelParticipants.ch1.map((p) => p.userId)).toEqual(["me", "bob"]);
  });

  it("restores our tile when the server lost us", () => {
    connectedRoom();
    voiceState("ch1", ["bob"]);
    expect(useVoiceStore.getState().channelParticipants.ch1.map((p) => p.userId)).toEqual(["bob", "me"]);
  });

  it("renames someone everywhere they are listed, tiles included", () => {
    const room = connectedRoom();
    room.addRemote("dave");
    voiceState("ch1", ["me", "dave"]);
    voiceState("ch2", ["erin"]);
    syncParticipants(useVoiceStore);

    handleGatewayEvent({ type: "profile_update", userId: "dave", username: "evosity" });

    const state = useVoiceStore.getState();
    expect(state.channelParticipants.ch1.find((p) => p.userId === "dave")?.username).toBe("evosity");
    expect(state.channelParticipants.ch2).toEqual([{ userId: "erin", username: "erin" }]);
    // The LiveKit name is still the old one; the tile shows the new one, and keeps it.
    expect(state.participants.find((p) => p.userId === "dave")?.username).toBe("evosity");
    syncParticipants(useVoiceStore);
    expect(useVoiceStore.getState().participants.find((p) => p.userId === "dave")?.username).toBe("evosity");
  });
});

describe("participants", () => {
  it("lists us first, then remote participants with mute and deafen state", () => {
    const room = connectedRoom();
    const bob = room.addRemote("bob");
    bob.isMicrophoneEnabled = false;
    bob.metadata = JSON.stringify({ deafened: true });
    room.addRemote("carol").metadata = "not json";
    useVoiceStore.setState({ isMuted: true });
    syncParticipants(useVoiceStore);

    expect(useVoiceStore.getState().participants).toEqual([
      { userId: "me", username: "Me", isMuted: true, isDeafened: false },
      { userId: "bob", username: "bob", isMuted: true, isDeafened: true },
      { userId: "carol", username: "carol", isMuted: false, isDeafened: false },
    ]);
  });
});

describe("participants from a pop-out viewer", () => {
  it("are left out", () => {
    const room = connectedRoom();
    room.addRemote("me-viewer").permissions = { canPublish: false };
    syncParticipants(useVoiceStore);

    expect(useVoiceStore.getState().participants.map((p) => p.userId)).toEqual(["me"]);
  });
});

describe("screen sharers", () => {
  function share(room: FakeRoom, identity: string) {
    const participant = room.remoteParticipants.get(identity) ?? room.addRemote(identity);
    participant.videoTrackPublications.set(`TR_${identity}`, { source: "screen_share", isEncrypted: true });
    syncScreenSharers(useVoiceStore);
  }

  it("pins the first sharer and keeps the pin while it is live", () => {
    const room = connectedRoom();
    share(room, "bob");
    share(room, "carol");
    expect(useVoiceStore.getState().pinnedScreenShare).toBe("bob");

    useVoiceStore.getState().pinScreenShare("carol");
    syncScreenSharers(useVoiceStore);
    expect(useVoiceStore.getState().pinnedScreenShare).toBe("carol");
  });

  it("moves the pin when the pinned sharer stops", () => {
    const room = connectedRoom();
    share(room, "bob");
    share(room, "carol");
    room.remoteParticipants.get("bob")!.videoTrackPublications.clear();
    syncScreenSharers(useVoiceStore);

    expect(useVoiceStore.getState().pinnedScreenShare).toBe("carol");
  });

  it("leaves theatre mode once nobody shares", () => {
    const room = connectedRoom();
    share(room, "bob");
    useVoiceStore.setState({ theatreMode: true });
    room.remoteParticipants.get("bob")!.videoTrackPublications.clear();
    syncScreenSharers(useVoiceStore);

    expect(useVoiceStore.getState()).toMatchObject({ screenSharers: [], pinnedScreenShare: null, theatreMode: false });
  });
});
