import { useMemo } from "react";
import type { Channel } from "@/types/shared.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useVoiceStore } from "@/stores/voice/index.js";

/** Drag data type for a member dragged from the rail; dropping it on a room invites them. */
export const MEMBER_DRAG_TYPE = "application/flux-member";

/** Which room each person is talking in, by user id. */
export function useVoiceRooms(): Map<string, Channel> {
  const channels = useChatStore((s) => s.channels);
  const channelParticipants = useVoiceStore((s) => s.channelParticipants);
  return useMemo(() => {
    const byUser = new Map<string, Channel>();
    for (const channel of channels) {
      if (channel.type !== "voice") continue;
      for (const p of channelParticipants[channel.id] ?? []) byUser.set(p.userId, channel);
    }
    return byUser;
  }, [channels, channelParticipants]);
}
