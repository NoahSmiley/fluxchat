import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { Volume2, Monitor, Music, type LucideIcon } from "lucide-react";
import { useVoiceStore } from "@/stores/voice/index.js";
import type { VoiceUser } from "@/stores/voice/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useSpotifyStore } from "@/stores/spotify/index.js";
import { SoundboardPanel } from "@/components/music/SoundboardPanel.js";
import { MusicPanel } from "@/components/music/MusicPanel.js";
import { PinnedStreamFloating } from "./PinnedStreamFloating.js";
import { StreamsTab } from "./StreamsTab.js";
import { VoiceControlsBar } from "./VoiceControlsBar.js";
import { VoiceJoinPrompt } from "./VoiceJoinPrompt.js";
import { VoiceParticipantGrid } from "./VoiceParticipantGrid.js";

type Tab = "voice" | "streams" | "music" | "sounds";

const TABS: { id: Tab; label: string; icon: LucideIcon }[] = [
  { id: "voice", label: "Voice", icon: Volume2 },
  { id: "streams", label: "Streams", icon: Monitor },
  { id: "music", label: "Music", icon: Music },
  { id: "sounds", label: "Sounds", icon: Volume2 },
];

/** Everyone in the channel: LiveKit participants plus users the gateway announced who are still connecting. */
function useChannelUsers(): VoiceUser[] {
  const { participants, announced } = useVoiceStore(useShallow((s) => ({
    participants: s.participants,
    announced: s.connectedChannelId ? s.channelParticipants[s.connectedChannelId] : undefined,
  })));
  return useMemo(() => {
    const present = new Set(participants.map((p) => p.userId));
    const connecting = (announced ?? [])
      .filter((p) => !present.has(p.userId))
      .map((p) => ({ userId: p.userId, username: p.username, isMuted: false, isDeafened: false }));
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
  const users = useChannelUsers();
  const [activeTab, setActiveTab] = useState<Tab>("voice");

  const channelId = channel?.id;
  const isConnected = !!channelId && connectedChannelId === channelId;
  const screenSharerIds = useMemo(() => new Set(screenSharers.map((s) => s.participantId)), [screenSharers]);
  // After an unpin the store holds no pin until the next sync; show the first sharer meanwhile.
  const pinnedId = pinnedScreenShare ?? screenSharers[0]?.participantId;
  const pinnedSharer = screenSharers.find((s) => s.participantId === pinnedId);
  const otherSharers = screenSharers.filter((s) => s.participantId !== pinnedId);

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

  if (!isConnected) {
    return (
      <div className={`voice-channel-view ${theatreMode ? "theatre" : ""}`}>
        {channel && <VoiceJoinPrompt channelId={channel.id} channelName={channel.name} />}
      </div>
    );
  }

  return (
    <div className={`voice-channel-view ${theatreMode ? "theatre" : ""}`}>
      <div className="voice-channel-tabs">
        {TABS.map(({ id, label, icon: Icon }) => (
          <button key={id} className={`voice-tab ${activeTab === id ? "active" : ""}`} onClick={() => setActiveTab(id)}>
            <Icon size={14} /> {label}
            {id === "streams" && screenSharers.length > 0 && <span className="voice-tab-badge">{screenSharers.length}</span>}
          </button>
        ))}
      </div>

      {connectionError && <div className="voice-error">{connectionError}</div>}

      {activeTab === "music" && <MusicPanel voiceChannelId={channelId} />}
      {activeTab === "sounds" && activeServerId && <SoundboardPanel serverId={activeServerId} channelId={channelId} />}
      {activeTab === "streams" && <StreamsTab pinned={pinnedSharer} others={otherSharers} audienceSize={users.length} />}
      {activeTab === "voice" && <VoiceParticipantGrid participants={users} members={members} screenSharerIds={screenSharerIds} />}

      <VoiceControlsBar />

      {activeTab !== "streams" && !floatingDismissed && pinnedSharer && (
        <PinnedStreamFloating
          participantId={pinnedSharer.participantId}
          username={pinnedSharer.username}
          onGoToStreams={() => {
            setActiveTab("streams");
            useVoiceStore.setState({ floatingDismissed: false });
          }}
        />
      )}
    </div>
  );
}
