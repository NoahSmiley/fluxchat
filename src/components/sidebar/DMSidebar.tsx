import { useShallow } from "zustand/react/shallow";
import { Lock } from "lucide-react";
import type { PresenceStatus } from "@/types/shared.js";
import { Avatar, Tooltip } from "@/components/ui/index.js";
import { useChatStore } from "@/stores/chat/index.js";
import { useDMStore } from "@/stores/dm/index.js";
import { SectionHeader } from "./SectionHeader.js";

/** Your direct message conversations, in the sidebar column while the DM view is open. */
export function DMSidebar() {
  const { dmChannels, activeDMChannelId, selectDM } = useDMStore(useShallow((s) => ({
    dmChannels: s.dmChannels, activeDMChannelId: s.activeDMChannelId, selectDM: s.selectDM,
  })));
  const { userStatuses, onlineUsers } = useChatStore(useShallow((s) => ({ userStatuses: s.userStatuses, onlineUsers: s.onlineUsers })));
  const conversations = [...dmChannels].sort((a, b) => a.otherUser.username.localeCompare(b.otherUser.username));

  return (
    <div className="channel-sidebar">
      <header className="sidebar-header">
        <div className="sidebar-header-static">
          <span className="sidebar-header-title truncate">Direct messages</span>
          <Tooltip content="End-to-end encrypted" describe={false}>
            <span className="sidebar-header-note" role="img" aria-label="End-to-end encrypted"><Lock /></span>
          </Tooltip>
        </div>
      </header>
      <div className="sidebar-scroll">
        <div className="sidebar-scroll-content">
          <section className="sidebar-section" aria-label="Conversations">
            <SectionHeader title="Conversations" />
            {conversations.length === 0 && (
              <p className="sidebar-empty">No conversations yet. Click someone on the rail to message them.</p>
            )}
            {conversations.map((dm) => {
              const status: PresenceStatus = userStatuses[dm.otherUser.id] ?? (onlineUsers.has(dm.otherUser.id) ? "online" : "offline");
              const dot = status === "offline" || status === "invisible" ? null : status;
              const active = dm.id === activeDMChannelId;
              return (
                <div key={dm.id} className="dm-row" data-active={active || undefined}>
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
