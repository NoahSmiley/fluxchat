import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";
import { PinnedStreamFloating } from "./PinnedStreamFloating.js";

/**
 * While in voice but looking elsewhere, keeps the pinned (or first) screen share in view until
 * it's closed; closed, it stays closed until sharing starts afresh, as in the call view. It floats
 * on a stage that shares the main view's grid area (screen-share-viewer.css), so it never covers
 * the rail or the sidebar.
 */
export function FloatingStream({ viewingVoice }: { viewingVoice: boolean }) {
  const { screenSharers, pinnedScreenShare, connectedChannelId, floatingDismissed } = useVoiceStore(useShallow((s) => ({
    screenSharers: s.screenSharers, pinnedScreenShare: s.pinnedScreenShare, connectedChannelId: s.connectedChannelId,
    floatingDismissed: s.floatingDismissed,
  })));
  const pinnedId = pinnedScreenShare ?? screenSharers[0]?.participantId;
  const sharer = screenSharers.find((s) => s.participantId === pinnedId);
  const sharing = screenSharers.length > 0;
  useEffect(() => {
    if (sharing) useVoiceStore.setState({ floatingDismissed: false });
  }, [sharing]);
  if (viewingVoice || !connectedChannelId || !sharer || floatingDismissed) return null;

  return (
    <div className="floating-stream-stage">
      <PinnedStreamFloating
        participantId={sharer.participantId}
        identity={sharer.identity}
        username={sharer.username}
        onGoToStreams={() => useChatStore.getState().selectChannel(connectedChannelId)}
      />
    </div>
  );
}
