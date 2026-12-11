import { useMemo } from "react";
import { useShallow } from "zustand/react/shallow";
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, DragOverlay } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { buildTree, flattenTree } from "@/lib/channel-tree.js";
import { glideFlow } from "@/lib/glideFlow.js";
import { useChatStore } from "@/stores/chat/index.js";
import { isMuteActive, useNotifStore } from "@/stores/notifications.js";
import type { SidebarOverlay } from "./ChannelSidebarMenus.js";
import { ChannelIcon, DRAG_ACTIVATION, SortableChannelItem } from "./SortableChannelItem.js";
import { useChannelReorder } from "./useChannelReorder.js";
import { SidebarThreads } from "@/components/chat/threads/SidebarThreads.js";

/**
 * The rows come and go on the compositor (src/lib/glideFlow.ts): collapsing a category, its rows
 * slide back up into it as the ones below slide up over their place; expanding, they drop into
 * place as the ones below slide down to make room. Transform and opacity only, never the rows'
 * heights. While a row is dragged the drag moves them, so the flow only notes where they show.
 */
const glideChannels = (list: HTMLElement | null) =>
  list ? glideFlow(list, { motion: "drop", paused: () => list.dataset.dragging !== undefined }) : undefined;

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

  // Voice channels and rooms are listed under Rooms (JoinVoiceSection).
  const treeChannels = useMemo(() => channels.filter((c) => !c.isRoom && c.type !== "voice"), [channels]);
  const tree = useMemo(() => buildTree(treeChannels), [treeChannels]);
  // What shows: a collapsed category's rows are gone (but for the way to the open channel).
  const visible = useMemo(() => flattenTree(tree, collapsed, activeChannelId), [tree, collapsed, activeChannelId]);
  const reorder = useChannelReorder(visible, serverId);
  const dragged = visible.find((n) => n.channel.id === reorder.activeId);

  if (visible.length === 0) {
    return <p className="sidebar-empty">{isOwnerOrAdmin ? "No channels yet. Create one with the plus above." : "No channels yet."}</p>;
  }

  return (
    <div
      ref={glideChannels}
      className="channel-list"
      data-dragging={reorder.activeId ? "" : undefined}
      onContextMenu={(e) => {
        e.preventDefault();
        onOverlay({ kind: "sidebarMenu", x: e.clientX, y: e.clientY });
      }}
    >
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragStart={reorder.onDragStart}
        onDragOver={reorder.onDragOver}
        onDragEnd={reorder.onDragEnd}
        onDragCancel={reorder.onDragCancel}
      >
        <SortableContext items={visible.map((n) => n.channel.id)} strategy={verticalListSortingStrategy}>
          {visible.map((node) => {
            const ch = node.channel;
            const isMuted = ch.type === "category"
              ? isMuteActive(mutedCategories[ch.id])
              : isMuteActive(mutedChannels[ch.id]) || (!!ch.parentId && isMuteActive(mutedCategories[ch.parentId]));
            return (
              <SortableChannelItem
                key={ch.id}
                node={node}

                isActive={ch.id === activeChannelId}
                isUnread={unreadChannels.has(ch.id) && ch.id !== activeChannelId}
                mentionCount={mentionCounts[ch.id] ?? 0}
                isMuted={isMuted}
                isCollapsed={collapsed.has(ch.id)}
                isOwnerOrAdmin={isOwnerOrAdmin}
                isDropTarget={ch.type === "category" && reorder.dropTargetCategoryId === ch.id}
                onToggleCollapse={() => onToggleCollapse(ch.id)}
                onSelect={() => ch.type !== "category" && selectChannel(ch.id)}
                onSettings={() => onOverlay({ kind: "settings", channel: ch })}
                onContextMenu={(e, channel) => onOverlay({ kind: "channelMenu", x: e.clientX, y: e.clientY, channel })}
              >
                {ch.type === "text" && <SidebarThreads channelId={ch.id} channelName={ch.name} depth={node.depth} muted={isMuted} />}
              </SortableChannelItem>
            );
          })}
        </SortableContext>

        <DragOverlay dropAnimation={null}>
          {dragged && (
            <div className="channel-drag-overlay">
              {dragged.channel.type !== "category" && <ChannelIcon type={dragged.channel.type} />}
              <span className={dragged.channel.type === "category" ? "type-2xs" : undefined}>{dragged.channel.name}</span>
            </div>
          )}
        </DragOverlay>
      </DndContext>
    </div>
  );
}
