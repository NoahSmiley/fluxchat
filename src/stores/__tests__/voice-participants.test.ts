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
vi.mock("@/stores/music/store.js", () => ({ useMusicStore: { getState: () => ({ attach: vi.fn(), detach: vi.fn(), room: null }) } }));

import { registerVerifiedFrames } from "@/lib/e2ee/verified-frames.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { screenRoomFrames } from "@/stores/voice/e2ee.js";
import { syncScreenSharers } from "@/stores/voice/participants.js";

const initialState = useVoiceStore.getState();
const handleGatewayEvent = mocks.gatewayOn.mock.calls[0][0] as (event: WSServerEvent) => void;

function voiceState(channelId: string, userIds: string[]) {
  handleGatewayEvent({ type: "voice_state", channelId, participants: userIds.map((userId) => ({ userId, username: userId })) });
}

/** The screen room of a call whose group is everyone these tests name. */
function connectedRoom() {
  const room = new FakeRoom();
  const frames = screenRoomFrames();
  frames.setGroup({ epoch: 0, members: ["me", "bob", "carol", "dave"], liveEpochs: [0] });
  registerVerifiedFrames(room, frames);
  useVoiceStore.setState({ screenRoom: room as unknown as Room, connectedChannelId: "ch1", localIdentity: "me" });
  return room;
}

function share(room: FakeRoom, identity: string) {
  const participant = room.remoteParticipants.get(identity) ?? room.addRemote(identity);
  participant.videoTrackPublications.set(`TR_${identity}`, { source: "screen_share", isEncrypted: true });
  syncScreenSharers(useVoiceStore);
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

  it("renames someone everywhere they are listed, their stream included", () => {
    const room = connectedRoom();
    share(room, "dave-stream");
    voiceState("ch1", ["me", "dave"]);
    voiceState("ch2", ["erin"]);

    handleGatewayEvent({ type: "profile_update", userId: "dave", username: "evosity" });

    const state = useVoiceStore.getState();
    expect(state.channelParticipants.ch1.find((p) => p.userId === "dave")?.username).toBe("evosity");
    expect(state.channelParticipants.ch2).toEqual([{ userId: "erin", username: "erin" }]);
    // The LiveKit name is still the old one; the stream shows the new one.
    expect(state.screenSharers).toEqual([{ participantId: "dave", identity: "dave-stream", username: "evosity" }]);
  });
});

describe("screen sharers", () => {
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

  it("lists only members of the call's group", () => {
    const room = connectedRoom();
    share(room, "bob");
    // erin left the call, and is back in the LiveKit room with an old token.
    share(room, "erin");
    share(room, "erin-stream");
    // A pop-out's identity never publishes as its member.
    share(room, "carol-viewer");
    expect(useVoiceStore.getState().screenSharers.map((s) => s.identity)).toEqual(["bob"]);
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
