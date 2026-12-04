import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AlertTriangle } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { useCallTabRequest } from "@/stores/voice/call-tab.js";
import { SoundboardPanel } from "@/components/music/SoundboardPanel.js";
import { MusicPanel } from "@/components/music/MusicPanel.js";
import { CallHeader, type CallTab } from "./CallHeader.js";
import { LobbyMusicBar } from "./LobbyMusicBar.js";
import { NowPlayingBar } from "./NowPlayingBar.js";
import { PinnedStreamFloating } from "./PinnedStreamFloating.js";
import { StreamsTab } from "./StreamsTab.js";
import { VoiceControlsBar } from "./VoiceControlsBar.js";
import { GoLiveDialog } from "./GoLiveDialog.js";
import { VoiceJoinPrompt } from "./VoiceJoinPrompt.js";
import { VoiceParticipantGrid, type CallParticipant } from "./VoiceParticipantGrid.js";

/** Everyone in the channel: LiveKit participants plus users the gateway announced who are still connecting. */
function useChannelUsers(): CallParticipant[] {
  const { participants, announced } = useVoiceStore(useShallow((s) => ({
    participants: s.participants,
    announced: s.connectedChannelId ? s.channelParticipants[s.connectedChannelId] : undefined,
  })));
  return useMemo(() => {
    const present = new Set(participants.map((p) => p.userId));
    const connecting = (announced ?? [])
      .filter((p) => !present.has(p.userId))
      .map((p) => ({ userId: p.userId, username: p.username, isMuted: false, isDeafened: false, connecting: true }));
    return [...participants, ...connecting];
  }, [participants, announced]);
}

export function VoiceChannelView() {
  const { channel, activeServerId, members } = useChatStore(useShallow((s) => ({
    channel: s.channels.find((c) => c.id === s.activeChannelId),
    activeServerId: s.activeServerId,
    members: s.members,
  })));
  const { connectedChannelId, connectionError, screenSharers, pinnedScreenShare, theatreMode, floatingDismissed } = useVoiceStore(useShallow((s) => ({
    connectedChannelId: s.connectedChannelId,
    connectionError: s.connectionError,
    screenSharers: s.screenSharers,
    pinnedScreenShare: s.pinnedScreenShare,
    theatreMode: s.theatreMode,
    floatingDismissed: s.floatingDismissed,
  })));
  const loadSession = useSpotifyStore((s) => s.loadSession);
  const requestedTab = useCallTabRequest((s) => s.tab);
  const users = useChannelUsers();
  const [activeTab, setActiveTab] = useState<CallTab>("voice");

  const channelId = channel?.id;
  const isConnected = !!channelId && connectedChannelId === channelId;
  const screenSharerIds = useMemo(() => new Set(screenSharers.map((s) => s.participantId)), [screenSharers]);
  // After an unpin the store holds no pin until the next sync; show the first sharer meanwhile.
  const pinnedId = pinnedScreenShare ?? screenSharers[0]?.participantId;
  const pinnedSharer = screenSharers.find((s) => s.participantId === pinnedId);
  const otherSharers = screenSharers.filter((s) => s.participantId !== pinnedId);
  const theatre = theatreMode && activeTab === "streams" && !!pinnedSharer;

  // Pick up a jam session on connect, and again whenever the user changes tabs (debounced in the store).
  useEffect(() => {
    if (isConnected && channelId) loadSession(channelId);
  }, [isConnected, channelId, activeTab, loadSession]);

  // Jump to the streams tab when the first share starts.
  const previousSharerCount = useRef(0);
  useEffect(() => {
    if (screenSharers.length > 0 && previousSharerCount.current === 0) {
      setActiveTab("streams");
      useVoiceStore.setState({ floatingDismissed: false });
    }
    previousSharerCount.current = screenSharers.length;
  }, [screenSharers.length]);

  // A tab asked for from outside (double-clicking the room's card); after the jump above, so it wins.
  useEffect(() => {
    if (!requestedTab) return;
    setActiveTab(requestedTab);
    useCallTabRequest.setState({ tab: null });
  }, [requestedTab]);

  // Escape leaves theatre mode.
  useEffect(() => {
    if (!theatre) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) useVoiceStore.getState().toggleTheatreMode();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [theatre]);

  const showStreams = (participantId?: string) => {
    if (participantId) useVoiceStore.getState().pinScreenShare(participantId);
    setActiveTab("streams");
    useVoiceStore.setState({ floatingDismissed: false });
  };

  if (!isConnected) {
    return (
      <div className="voice-channel-view">
        {channel && <VoiceJoinPrompt channelId={channel.id} channelName={channel.name} />}
      </div>
    );
  }

  return (
    <div className={`voice-channel-view ${theatre ? "theatre" : ""}`} data-tab={activeTab}>
      {!theatre && (
        <CallHeader
          channelName={channel.name}
          people={users.length}
          streams={screenSharers.length}
          tab={activeTab}
          onTab={setActiveTab}
        />
      )}

      {connectionError && (
        <div className="call-error" role="alert">
          <AlertTriangle aria-hidden="true" />
          <span>{connectionError}</span>
        </div>
      )}

      <div className="call-body">
        {activeTab === "voice" && (
          <>
            <VoiceParticipantGrid participants={users} members={members} screenSharerIds={screenSharerIds} onWatch={showStreams} />
            <div className="call-strips">
              <LobbyMusicBar />
              <NowPlayingBar onOpen={() => setActiveTab("music")} />
            </div>
          </>
        )}
        {activeTab === "streams" && <StreamsTab pinned={pinnedSharer} others={otherSharers} audienceSize={users.length} />}
        {activeTab === "music" && <MusicPanel voiceChannelId={channelId} />}
        {activeTab === "sounds" && activeServerId && <SoundboardPanel serverId={activeServerId} channelId={channelId} />}
      </div>

      <VoiceControlsBar />
      <GoLiveDialog />

      {activeTab !== "streams" && !floatingDismissed && pinnedSharer && (
        <PinnedStreamFloating
          participantId={pinnedSharer.participantId}
          identity={pinnedSharer.identity}
          username={pinnedSharer.username}
          onGoToStreams={() => showStreams()}
        />
      )}
    </div>
  );
}
