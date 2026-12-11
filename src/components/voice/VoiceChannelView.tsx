import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AlertTriangle } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { takeRequestedTab, useCallTabRequest, type CallTab } from "@/stores/voice/call-tab.js";
import { SoundboardPanel } from "@/components/music/SoundboardPanel.js";
import { MusicPanel } from "@/components/music/MusicPanel.js";
import { CallHeader } from "./CallHeader.js";
import { LobbyMusicBar } from "./LobbyMusicBar.js";
import { NowPlayingBar } from "./NowPlayingBar.js";
import { StreamsTab } from "./StreamsTab.js";
import { VoiceControlsBar } from "./VoiceControlsBar.js";
import { GoLiveDialog } from "./GoLiveDialog.js";
import { VoiceJoinPrompt } from "./VoiceJoinPrompt.js";
import { VoiceStage, type CallParticipant } from "./VoiceStage.js";
import { TabMotion } from "./callMotion.js";
import { watchStream } from "./watchActions.js";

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

/**
 * The call: its header with the tabs (Voice, Streams, Music, Sounds), the open tab, and the
 * controls. A stream starting or stopping never changes the tab or the stage; watching is chosen
 * (Watch) and happens on the Streams tab, and the watched stream floats over the other tabs
 * (FloatingStream, in MainLayout).
 */
export function VoiceChannelView() {
  const { channel, activeServerId, members } = useChatStore(useShallow((s) => ({
    channel: s.channels.find((c) => c.id === s.activeChannelId),
    activeServerId: s.activeServerId,
    members: s.members,
  })));
  const { connectedChannelId, connectionError, screenSharers, watchedId, poppedOut, theatreMode } = useVoiceStore(useShallow((s) => ({
    connectedChannelId: s.connectedChannelId,
    connectionError: s.connectionError,
    screenSharers: s.screenSharers,
    watchedId: s.watchedScreenShare,
    poppedOut: s.streamPoppedOut,
    theatreMode: s.theatreMode,
  })));
  const requestedTab = useCallTabRequest((s) => s.tab);
  const users = useChannelUsers();
  // What it opens on lands as it is: a Watch from elsewhere opens it on Streams.
  const [activeTab, setActiveTab] = useState<CallTab>(() => takeRequestedTab() ?? "voice");

  const channelId = channel?.id;
  const isConnected = !!channelId && connectedChannelId === channelId;
  const screenSharerIds = useMemo(() => new Set(screenSharers.map((s) => s.participantId)), [screenSharers]);
  // The watched stream fills the call view, from the Streams tab.
  const theatre = theatreMode && activeTab === "streams" && !!watchedId && !poppedOut;

  // Which tab shows, for the floating player and the stream toasts; before paint, so the
  // floating player never shows over the Streams tab for a frame.
  useLayoutEffect(() => {
    useCallTabRequest.setState({ shown: isConnected ? activeTab : null });
  }, [isConnected, activeTab]);
  useLayoutEffect(() => () => useCallTabRequest.setState({ shown: null }), []);

  // A tab asked for from outside (clicking the room's card, Watch).
  useEffect(() => {
    if (!requestedTab) return;
    setActiveTab(requestedTab);
    useCallTabRequest.setState({ tab: null });
  }, [requestedTab]);

  // Theatre mode belongs to the Streams tab: leaving it, by any way, leaves theatre mode.
  useEffect(() => {
    if (theatreMode && activeTab !== "streams") useVoiceStore.setState({ theatreMode: false });
  }, [theatreMode, activeTab]);
  useEffect(() => () => {
    if (useVoiceStore.getState().theatreMode) useVoiceStore.setState({ theatreMode: false });
  }, []);

  // Escape leaves theatre mode.
  useEffect(() => {
    if (!theatre) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) useVoiceStore.getState().toggleTheatreMode();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [theatre]);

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
              <VoiceStage participants={users} members={members} screenSharerIds={screenSharerIds} onWatch={watchStream} watchedId={watchedId} />
              <div className="call-strips">
                <LobbyMusicBar />
                <NowPlayingBar onOpen={() => setActiveTab("music")} />
              </div>
            </>
          )}
          {activeTab === "streams" && <StreamsTab />}
          {activeTab === "music" && <MusicPanel />}
          {activeTab === "sounds" && activeServerId && <SoundboardPanel serverId={activeServerId} channelId={channelId} />}
        </div>
      </TabMotion>

      <VoiceControlsBar />
      <GoLiveDialog />
    </div>
  );
}
