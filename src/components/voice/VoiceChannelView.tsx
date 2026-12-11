import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AlertTriangle } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useCallTabRequest, type CallTab } from "@/stores/voice/call-tab.js";
import { SoundboardPanel } from "@/components/music/SoundboardPanel.js";
import { MusicPanel } from "@/components/music/MusicPanel.js";
import { CallHeader } from "./CallHeader.js";
import { LobbyMusicBar } from "./LobbyMusicBar.js";
import { NowPlayingBar } from "./NowPlayingBar.js";
import { PinnedStreamFloating } from "./PinnedStreamFloating.js";
import { StreamsTab } from "./StreamsTab.js";
import { VoiceControlsBar } from "./VoiceControlsBar.js";
import { GoLiveDialog } from "./GoLiveDialog.js";
import { VoiceJoinPrompt } from "./VoiceJoinPrompt.js";
import { VoiceStage, type CallParticipant } from "./VoiceStage.js";
import { TabMotion } from "./callMotion.js";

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
  // The pinned stream fills the call view, from the voice tab's stage or the streams tab.
  const theatre = theatreMode && (activeTab === "voice" || activeTab === "streams") && !!pinnedSharer;

  // When the first share starts, bring it on stage: the voice tab shows it with everyone under it
  // (the streams tab, if that's open, shows it too).
  const previousSharerCount = useRef(0);
  useEffect(() => {
    if (screenSharers.length > 0 && previousSharerCount.current === 0) {
      setActiveTab((tab) => (tab === "streams" ? tab : "voice"));
      useVoiceStore.setState({ floatingDismissed: false });
    }
    previousSharerCount.current = screenSharers.length;
  }, [screenSharers.length]);

  // A tab asked for from outside (clicking the room's card); after the jump above, so it wins.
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

  const showStreams = useCallback(() => {
    setActiveTab("streams");
    useVoiceStore.setState({ floatingDismissed: false });
  }, []);
  // A sharer's screen mark on the stage puts their stream there. The same function from render
  // to render: the faces are memoized on it.
  const watch = useCallback((participantId: string) => useVoiceStore.getState().pinScreenShare(participantId), []);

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

      {/* A tab slides in from its side as the last one slides out the other way (callMotion.tsx). */}
      <TabMotion tab={activeTab}>
        <div key={activeTab} className="call-panel">
          {activeTab === "voice" && (
            <>
              <VoiceStage participants={users} members={members} screenSharerIds={screenSharerIds} onWatch={watch} stream={pinnedSharer} />
              <div className="call-strips">
                <LobbyMusicBar />
                <NowPlayingBar onOpen={() => setActiveTab("music")} />
              </div>
            </>
          )}
          {activeTab === "streams" && <StreamsTab pinned={pinnedSharer} others={otherSharers} audienceSize={users.length} />}
          {activeTab === "music" && <MusicPanel />}
          {activeTab === "sounds" && activeServerId && <SoundboardPanel serverId={activeServerId} channelId={channelId} />}
        </div>
      </TabMotion>

      <VoiceControlsBar />
      <GoLiveDialog />

      {/* Over the music and sounds tabs: the voice and streams tabs show the stream themselves. */}
      {(activeTab === "music" || activeTab === "sounds") && !floatingDismissed && pinnedSharer && (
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
