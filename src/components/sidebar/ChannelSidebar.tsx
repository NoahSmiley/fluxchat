import { useState } from "react";
import { loadCollapsed, saveCollapsed } from "@/lib/channel-tree.js";
import { useChatStore } from "@/stores/chat/index.js";
import { VoiceStatusBar } from "@/components/voice/VoiceStatusBar.js";
import { ChannelSidebarMenus, type SidebarOverlay } from "./ChannelSidebarMenus.js";
import { ChannelTree } from "./ChannelTree.js";
import { JoinVoiceSection } from "./JoinVoiceSection.js";
import { useToggleSet } from "./useToggleSet.js";

export function ChannelSidebar() {
  const serverId = useChatStore((s) => s.activeServerId);
  const isOwnerOrAdmin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
    return role === "owner" || role === "admin";
  });
  const [overlay, setOverlay] = useState<SidebarOverlay | null>(null);
  const [renamingRoomId, setRenamingRoomId] = useState<string | null>(null);
  const [collapsed, toggleCollapsed] = useToggleSet(loadCollapsed, saveCollapsed);

  return (
    <div className="channel-sidebar">
      {serverId && (
        <>
          <ChannelTree
            serverId={serverId}
            isOwnerOrAdmin={isOwnerOrAdmin}
            collapsed={collapsed}
            onToggleCollapse={toggleCollapsed}
            onOverlay={setOverlay}
          />
          <JoinVoiceSection
            serverId={serverId}
            isOwnerOrAdmin={isOwnerOrAdmin}
            renamingRoomId={renamingRoomId}
            onRenameDone={() => setRenamingRoomId(null)}
            onOverlay={setOverlay}
          />
        </>
      )}
      <VoiceStatusBar />
      {serverId && (
        <ChannelSidebarMenus
          overlay={overlay}
          open={setOverlay}
          serverId={serverId}
          isOwnerOrAdmin={isOwnerOrAdmin}
          collapsed={collapsed}
          onToggleCollapse={toggleCollapsed}
          onRenameRoom={setRenamingRoomId}
        />
      )}
    </div>
  );
}
