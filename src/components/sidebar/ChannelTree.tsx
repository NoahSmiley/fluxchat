import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, DragOverlay } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { Plus } from "lucide-react";
import { buildTree, flattenTree } from "@/lib/channel-tree.js";
import { useChatStore } from "@/stores/chat/index.js";
import { isMuteActive, useNotifStore } from "@/stores/notifications.js";
import type { SidebarOverlay } from "./ChannelSidebarMenus.js";
import { GamesSection, isGamesCategory, isInGamesSection } from "./GamesSection.js";
import { ChannelIcon, DRAG_ACTIVATION, SortableChannelItem } from "./SortableChannelItem.js";
import { useChannelReorder } from "./useChannelReorder.js";

export function ChannelTree({ serverId, isOwnerOrAdmin, collapsed, onToggleCollapse, onOverlay }: {
  serverId: string;
  isOwnerOrAdmin: boolean;
  collapsed: Set<string>;
  onToggleCollapse: (id: string) => void;
  onOverlay: (overlay: SidebarOverlay) => void;
}) {
  const { channels, activeChannelId, unreadChannels, mentionCounts, selectChannel } = useChatStore(useShallow((s) => ({
    channels: s.channels, activeChannelId: s.activeChannelId, unreadChannels: s.unreadChannels,
    mentionCounts: s.mentionCounts, selectChannel: s.selectChannel,
  })));
  const { mutedChannels, mutedCategories } = useNotifStore(useShallow((s) => ({
    mutedChannels: s.mutedChannels, mutedCategories: s.mutedCategories,
  })));
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: DRAG_ACTIVATION }));

  // Voice channels and rooms are listed by JoinVoiceSection, and the games category by GamesSection.
  const treeChannels = useMemo(() => {
    const gamesCategoryId = channels.find(isGamesCategory)?.id ?? null;
    return channels.filter((c) => !c.isRoom && c.type !== "voice" && !isInGamesSection(c, gamesCategoryId));
  }, [channels]);
  const flatList = useMemo(
    () => flattenTree(buildTree(treeChannels), collapsed, activeChannelId),
    [treeChannels, collapsed, activeChannelId],
  );
  const reorder = useChannelReorder(flatList, serverId);
  const dragged = flatList.find((n) => n.channel.id === reorder.activeId);

  return (
    <div
      className="channel-list"
      onContextMenu={(e) => {
        e.preventDefault();
        if (isOwnerOrAdmin) onOverlay({ kind: "sidebarMenu", x: e.clientX, y: e.clientY });
      }}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={reorder.onDragStart}
        onDragOver={reorder.onDragOver}
        onDragEnd={reorder.onDragEnd}
      >
        <SortableContext items={flatList.map((n) => n.channel.id)} strategy={verticalListSortingStrategy}>
          {flatList.map((node) => {
            const ch = node.channel;
            return (
              <SortableChannelItem
                key={ch.id}
                node={node}
                isActive={ch.id === activeChannelId}
                isUnread={unreadChannels.has(ch.id) && ch.id !== activeChannelId}
                mentionCount={mentionCounts[ch.id] ?? 0}
                isMuted={ch.type === "category"
                  ? isMuteActive(mutedCategories[ch.id])
                  : isMuteActive(mutedChannels[ch.id]) || (!!ch.parentId && isMuteActive(mutedCategories[ch.parentId]))}
                isCollapsed={collapsed.has(ch.id)}
                isOwnerOrAdmin={isOwnerOrAdmin}
                isDragging={reorder.activeId === ch.id}
                isDropTarget={ch.type === "category" && reorder.dropTargetCategoryId === ch.id}
                onToggleCollapse={() => onToggleCollapse(ch.id)}
                onSelect={() => ch.type !== "category" && selectChannel(ch.id)}
                onSettings={() => onOverlay({ kind: "settings", channel: ch })}
                onContextMenu={(e, channel) => onOverlay({ kind: "channelMenu", x: e.clientX, y: e.clientY, channel })}
              />
            );
          })}
        </SortableContext>

        <DragOverlay>
          {dragged && (
            <div className="channel-drag-overlay">
              <ChannelIcon type={dragged.channel.type} />
              <span>{dragged.channel.name}</span>
            </div>
          )}
        </DragOverlay>
      </DndContext>

      <GamesSection
        serverId={serverId}
        isOwnerOrAdmin={isOwnerOrAdmin}
        collapsed={collapsed}
        onToggleCollapse={onToggleCollapse}
        onOverlay={onOverlay}
      />

      <div className="channel-list-spacer" />
      <button className="channel-add-floating-btn" onClick={() => onOverlay({ kind: "create" })} title="Create Channel">
        <Plus size={14} />
      </button>
    </div>
  );
}
