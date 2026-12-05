import { useState } from "react";
import { Plus } from "lucide-react";
import { loadCollapsed, loadCollapsedRooms, saveCollapsed, saveCollapsedRooms } from "@/lib/channel-tree.js";
import { useChatStore } from "@/stores/chat/index.js";
import { IconButton } from "@/components/ui/index.js";
import { ChannelSidebarMenus, type SidebarOverlay } from "./ChannelSidebarMenus.js";
import { ChannelTree } from "./ChannelTree.js";
import { CreateRoomRow, JoinVoiceSection } from "./JoinVoiceSection.js";
import { SectionHeader } from "./SectionHeader.js";
import { useToggleSet } from "./useToggleSet.js";

/** The server's channels and rooms. */
export function ChannelSidebar() {
  const serverId = useChatStore((s) => s.activeServerId);
  const isOwnerOrAdmin = useChatStore((s) => {
    const role = s.servers.find((sv) => sv.id === s.activeServerId)?.role;
    return role === "owner" || role === "admin";
  });
  const [overlay, setOverlay] = useState<SidebarOverlay | null>(null);
  const [renamingRoomId, setRenamingRoomId] = useState<string | null>(null);
  const [collapsed, toggleCollapsed] = useToggleSet(loadCollapsed, saveCollapsed);
  const [collapsedRooms, toggleRoomCollapsed] = useToggleSet(loadCollapsedRooms, saveCollapsedRooms);

  if (!serverId) return <div className="channel-sidebar" />;

  return (
    <div className="channel-sidebar">
      <div className="sidebar-scroll">
        <div className="sidebar-scroll-content">
          <section className="sidebar-section" aria-label="Channels">
            <SectionHeader
              title="Channels"
              action={isOwnerOrAdmin && (
                <IconButton size="sm" label="Create channel" icon={<Plus />} onClick={() => setOverlay({ kind: "create" })} />
              )}
            />
            <ChannelTree
              serverId={serverId}
              isOwnerOrAdmin={isOwnerOrAdmin}
              collapsed={collapsed}
              onToggleCollapse={toggleCollapsed}
              onOverlay={setOverlay}
            />
          </section>
          <div className="sidebar-foot" data-glide-scope="">
            <JoinVoiceSection
              serverId={serverId}
              isOwnerOrAdmin={isOwnerOrAdmin}
              renamingRoomId={renamingRoomId}
              collapsedRooms={collapsedRooms}
              onToggleRoomCollapse={toggleRoomCollapsed}
              onRenameDone={() => setRenamingRoomId(null)}
              onOverlay={setOverlay}
            />
            <CreateRoomRow serverId={serverId} />
          </div>
        </div>
      </div>
      <ChannelSidebarMenus
        overlay={overlay}
        open={setOverlay}
        serverId={serverId}
        isOwnerOrAdmin={isOwnerOrAdmin}
        collapsed={collapsed}
        onToggleCollapse={toggleCollapsed}
        collapsedRooms={collapsedRooms}
        onToggleRoomCollapse={toggleRoomCollapsed}
        onRenameRoom={setRenamingRoomId}
      />
    </div>
  );
}
