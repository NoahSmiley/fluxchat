import { STREAM_VOLUME_DEFAULT } from "./settings.js";
import type { E2EEServerEvent, WSServerEvent } from "@/types/shared.js";
import { gateway } from "@/lib/ws.js";
import { broadcastState, onCommand, isPopout } from "@/lib/broadcast.js";
import { useAuthStore } from "@/stores/auth.js";
import { updateLobbyMusic } from "./lobby.js";
import { noteRename, syncScreenSharers } from "./participants.js";
import { activeSession, followVoiceServer, initNativeVoice, noteOccupants, reannounceVoiceState } from "./session.js";
import type { VoiceState, VoiceStore } from "./types.js";

type VoiceStateEvent = Extract<WSServerEvent, { type: "voice_state" }>;

function handleVoiceState(store: VoiceStore, { channelId, participants }: VoiceStateEvent) {
  const { connectedChannelId, localIdentity, participants: present } = store.getState();
  const connectedHere = connectedChannelId === channelId;
  let occupants = participants;
  if (connectedHere) {
    if (localIdentity && !occupants.some((p) => p.userId === localIdentity)) {
      // The server lost track of us (e.g. it restarted): keep our tile and tell it again.
      const username = present.find((p) => p.userId === localIdentity)?.username
        ?? useAuthStore.getState().user?.username
        ?? localIdentity.slice(0, 8);
      occupants = [...occupants, { userId: localIdentity, username }];
      reannounceVoiceState();
    }
  } else {
    // A stale broadcast must not put us back into a channel we left.
    const userId = useAuthStore.getState().user?.id;
    if (userId) occupants = occupants.filter((p) => p.userId !== userId);
  }
  store.setState((s) => ({ channelParticipants: { ...s.channelParticipants, [channelId]: occupants } }));
  if (connectedHere) {
    noteOccupants(store, occupants.find((p) => p.userId === localIdentity));
    updateLobbyMusic(store);
  }
}

/** Someone renamed themselves: every list that shows them takes the new name. */
function handleRename(store: VoiceStore, userId: string, username: string) {
  noteRename(userId, username);
  store.setState((s) => ({
    channelParticipants: Object.fromEntries(Object.entries(s.channelParticipants).map(([channelId, occupants]) => [
      channelId,
      occupants.some((p) => p.userId === userId) ? occupants.map((p) => (p.userId === userId ? { ...p, username } : p)) : occupants,
    ])),
  }));
  syncScreenSharers(store);
}

function broadcastVoiceState({ connectedChannelId, localIdentity, screenSharers, watchedScreenShare, streamVolumes }: VoiceState) {
  // The pop-out shows the stream we watch.
  const sharer = screenSharers.find((s) => s.participantId === watchedScreenShare);
  broadcastState({
    type: "voice-state",
    connectedChannelId,
    selfId: localIdentity,
    screenSharerParticipantId: sharer?.participantId ?? null,
    screenSharerIdentity: sharer?.identity ?? null,
    screenSharerUsername: sharer?.username ?? null,
    screenSharerStreamVolume: sharer ? (streamVolumes[sharer.participantId] ?? STREAM_VOLUME_DEFAULT) : null,
  });
}

const E2EE_EVENTS: ReadonlySet<string> = new Set<E2EEServerEvent["type"]>([
  "e2ee_create", "e2ee_proposals", "e2ee_commit", "e2ee_welcome", "e2ee_execute",
]);

function isE2EEEvent(event: WSServerEvent): event is E2EEServerEvent {
  return E2EE_EVENTS.has(event.type);
}

/** Gateway voice presence, plus voice state for popout windows (from the main window only). */
export function initVoiceEvents(store: VoiceStore) {
  gateway.on((event) => {
    if (event.type === "voice_state") handleVoiceState(store, event);
    else if (event.type === "profile_update" && event.username) handleRename(store, event.userId, event.username);
    else if (isE2EEEvent(event)) activeSession()?.encryption?.handle(event);
  });
  gateway.onConnect(reannounceVoiceState);

  if (isPopout()) return;
  gateway.on((event) => {
    if (event.type === "voice_server_changed") void followVoiceServer(store, event.channelId);
  });
  initNativeVoice(store);
  store.subscribe((state, prev) => {
    if (
      state.connectedChannelId !== prev.connectedChannelId ||
      state.screenSharers !== prev.screenSharers ||
      state.watchedScreenShare !== prev.watchedScreenShare ||
      state.streamVolumes !== prev.streamVolumes
    ) {
      broadcastVoiceState(state);
    }
  });
  onCommand((command) => {
    if (command.type === "stream-volume") {
      // The pop-out's volume: its stream's audio plays here.
      if (command.volume !== undefined) store.getState().setStreamVolume(command.userId, command.volume);
      if (command.muted !== undefined) store.getState().setStreamMuted(command.userId, command.muted);
      return;
    }
    if (command.type !== "request-state") return;
    broadcastVoiceState(store.getState());
    activeSession()?.encryption?.keys.broadcastScreenKeys();
  });
}
