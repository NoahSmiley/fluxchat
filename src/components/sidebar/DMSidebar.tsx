import { useShallow } from "zustand/react/shallow";
import { Lock } from "lucide-react";
import type { PresenceStatus } from "@/types/shared.js";
import { Avatar, Tooltip } from "@/components/ui/index.js";
import { useAuthStore } from "@/stores/auth.js";
import { useChatStore } from "@/stores/chat/index.js";
import { isNotes, useDMStore } from "@/stores/dm/index.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { SectionHeader } from "./SectionHeader.js";

/** A conversation that starts drops into place as the rest slide down for it (src/lib/glideFlow.ts). */
const glideConversations = (list: HTMLElement | null) => (list ? glideFlow(list, { motion: "drop" }) : undefined);

/**
 * Your direct message conversations, in the sidebar column while the DM view is open. Your notes
 * to yourself come first, always there: your name with a quiet "You", opening the conversation
 * (and making it, the first time).
 */
export function DMSidebar() {
  const { dmChannels, activeDMChannelId, selectDM, openDM } = useDMStore(useShallow((s) => ({
    dmChannels: s.dmChannels, activeDMChannelId: s.activeDMChannelId, selectDM: s.selectDM, openDM: s.openDM,
  })));
  const { userStatuses, onlineUsers } = useChatStore(useShallow((s) => ({ userStatuses: s.userStatuses, onlineUsers: s.onlineUsers })));
  const self = useAuthStore((s) => s.user);
  const notes = dmChannels.find((d) => isNotes(d, self?.id));
  const conversations = dmChannels.filter((d) => d !== notes).sort((a, b) => a.otherUser.username.localeCompare(b.otherUser.username));
  const notesActive = !!notes && notes.id === activeDMChannelId;

  // No header, like the channel view: the list starts at the same height in both, and the lock
  // on the section label says the conversations are end-to-end encrypted.
  return (
    <div className="channel-sidebar">
      <div className="sidebar-scroll">
        <div className="sidebar-scroll-content">
          <section ref={glideConversations} className="sidebar-section dm-list" aria-label="Conversations">
            <SectionHeader
              title="Conversations"
              note={(
                <Tooltip content="End-to-end encrypted" describe={false}>
                  <span className="sidebar-section-note" role="img" aria-label="End-to-end encrypted"><Lock /></span>
                </Tooltip>
              )}
            />
            {self && (
              <div className="dm-row" data-active={notesActive || undefined} data-notes="">
                <button
                  type="button"
                  className="dm-row-main"
                  aria-current={notesActive ? "page" : undefined}
                  aria-label={`${self.username}, notes to yourself`}
                  onClick={() => (notes ? selectDM(notes.id) : openDM(self.id))}
                >
                  <Avatar name={self.username} src={self.image} size={24} decorative />
                  <span className="dm-row-name truncate">{self.username}</span>
                  <span className="dm-row-you" aria-hidden="true">You</span>
                </button>
              </div>
            )}
            {conversations.length === 0 && (
              <p className="sidebar-empty">No conversations yet. Click someone on the rail to message them.</p>
            )}
            {conversations.map((dm) => {
              const status: PresenceStatus = userStatuses[dm.otherUser.id] ?? (onlineUsers.has(dm.otherUser.id) ? "online" : "offline");
              const dot = status === "offline" || status === "invisible" ? null : status;
              const active = dm.id === activeDMChannelId;
              return (
                <div key={dm.id} className="dm-row" data-glide="" data-active={active || undefined}>
                  <button
                    type="button"
                    className="dm-row-main"
                    aria-current={active ? "page" : undefined}
                    onClick={() => selectDM(dm.id)}
                  >
                    <Avatar name={dm.otherUser.username} src={dm.otherUser.image} size={24} status={dot} decorative />
                    <span className="dm-row-name truncate">{dm.otherUser.username}</span>
                  </button>
                </div>
              );
            })}
          </section>
        </div>
      </div>
    </div>
  );
}
