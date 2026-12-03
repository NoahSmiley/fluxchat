import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { AudioLines, CheckCheck, ChevronDown, Plus } from "lucide-react";
import { loadCollapsed, loadCollapsedRooms, saveCollapsed, saveCollapsedRooms } from "@/lib/channel-tree.js";
import { useChatStore } from "@/stores/chat/index.js";
import { DropdownMenu, IconButton, type MenuEntry } from "@/components/ui/index.js";
import { ChannelSidebarMenus, type SidebarOverlay } from "./ChannelSidebarMenus.js";
import { ChannelTree } from "./ChannelTree.js";
import { createRoom, useOpenRoomBlock } from "./JoinVoiceHelpers.js";
import { CreateRoomRow, JoinVoiceSection } from "./JoinVoiceSection.js";
import { SectionHeader } from "./SectionHeader.js";
import { useToggleSet } from "./useToggleSet.js";

/** The server's name, opening the server menu. */
function ServerHeader({ serverId, isOwnerOrAdmin, onOverlay }: {
  serverId: string;
  isOwnerOrAdmin: boolean;
  onOverlay: (overlay: SidebarOverlay) => void;
}) {
  const { name, hasUnread } = useChatStore(useShallow((s) => ({
    name: s.servers.find((sv) => sv.id === serverId)?.name ?? "",
    hasUnread: s.unreadChannels.size > 0 || Object.keys(s.mentionCounts).length > 0,
  })));
  const canOpenRoom = useOpenRoomBlock() === null;

  const items: MenuEntry[] = [
    ...(isOwnerOrAdmin ? [{ label: "Create channel", icon: <Plus />, onClick: () => onOverlay({ kind: "create" }) }] : []),
    ...(canOpenRoom ? [{ label: "Create room", icon: <AudioLines />, onClick: () => createRoom(serverId) }] : []),
    { type: "separator" },
    {
      label: "Mark all as read",
      icon: <CheckCheck />,
      disabled: !hasUnread,
      onClick: () => {
        const { markChannelRead, unreadChannels, mentionCounts } = useChatStore.getState();
        for (const id of new Set([...unreadChannels, ...Object.keys(mentionCounts)])) markChannelRead(id);
      },
    },
  ];

  return (
    <header className="sidebar-header">
      <DropdownMenu
        aria-label="Server"
        items={items}
        trigger={(
          <button type="button" className="sidebar-header-button">
            <span className="sidebar-header-title">{name}</span>
            <ChevronDown className="sidebar-header-chevron" aria-hidden="true" />
          </button>
        )}
      />
    </header>
  );
}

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
      <ServerHeader serverId={serverId} isOwnerOrAdmin={isOwnerOrAdmin} onOverlay={setOverlay} />
      <div className="sidebar-scroll">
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
        <div className="sidebar-foot">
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
