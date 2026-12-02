import { useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { DndContext, closestCenter, PointerSensor, useSensor, useSensors, DragOverlay, type DragEndEvent } from "@dnd-kit/core";
import { SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { ChevronRight, Plus, Settings } from "lucide-react";
import type { Channel } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { GAME_CHANNELS, type GameChannelDef } from "@/lib/gameChannels.js";
import { useChatStore } from "@/stores/chat/index.js";
import type { SidebarOverlay } from "./ChannelSidebarMenus.js";
import { ChannelIcon, DRAG_ACTIVATION, useSortableRow } from "./SortableChannelItem.js";
import { saveChannelOrder } from "./useChannelReorder.js";

/** The "Games" section lists the built-in game pages plus the text channels of a category named "games". */
export function isGamesCategory(c: Pick<Channel, "type" | "name">) {
  return c.type === "category" && c.name.toLowerCase() === "games";
}

export function isInGamesSection(c: Channel, gamesCategoryId: string | null) {
  return !!gamesCategoryId && (c.id === gamesCategoryId || c.parentId === gamesCategoryId);
}

type GamesItem = { id: string; kind: "game"; game: GameChannelDef } | { id: string; kind: "text"; channel: Channel };

/**
 * Game pages come first; a text channel's position is its index in the combined list,
 * so channels can be dragged between (or above) the game pages.
 */
function mergeItems(textChannels: Channel[]): GamesItem[] {
  const items: GamesItem[] = GAME_CHANNELS.map((game) => ({ id: game.id, kind: "game", game }));
  for (const channel of textChannels) {
    items.splice(Math.min(Math.max(0, channel.position), items.length), 0, { id: channel.id, kind: "text", channel });
  }
  return items;
}

function GamesRow({ item, isActive, isUnread, mentionCount, onSelect, onSettings, onContextMenu }: {
  item: GamesItem;
  isActive: boolean;
  isUnread: boolean;
  mentionCount: number;
  onSelect: () => void;
  onSettings?: () => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  return (
    <div className={`channel-item-wrapper${isUnread ? " channel-item-has-unread" : ""}`}>
      <button className={`channel-item ${isActive ? "active" : ""} ${isUnread ? "unread" : ""}`} onClick={onSelect} onContextMenu={onContextMenu}>
        {item.kind === "game"
          ? <img src={item.game.iconImage} alt={item.game.name} className="channel-game-icon" />
          : <ChannelIcon type="text" />}
        <span className="channel-item-name">{item.kind === "game" ? item.game.name : item.channel.name}</span>
      </button>
      {onSettings && (
        <button className="channel-settings-btn" onClick={onSettings} title="Channel Settings">
          <Settings size={13} />
        </button>
      )}
      {mentionCount > 0 && <span className="channel-mention-badge">{mentionCount}</span>}
    </div>
  );
}

function SortableGamesRow({ isDragging, canDrag, ...props }: React.ComponentProps<typeof GamesRow> & { isDragging: boolean; canDrag: boolean }) {
  const row = useSortableRow(props.item.id, canDrag, isDragging);
  return (
    <div {...row} className={props.isActive ? "channel-sortable-active" : undefined}>
      <GamesRow {...props} />
    </div>
  );
}

export function GamesSection({ serverId, isOwnerOrAdmin, collapsed, onToggleCollapse, onOverlay }: {
  serverId: string;
  isOwnerOrAdmin: boolean;
  collapsed: Set<string>;
  onToggleCollapse: (id: string) => void;
  onOverlay: (overlay: SidebarOverlay) => void;
}) {
  const { channels, activeChannelId, activeGameId, unreadChannels, mentionCounts, selectChannel } = useChatStore(useShallow((s) => ({
    channels: s.channels, activeChannelId: s.activeChannelId, activeGameId: s.activeGameId,
    unreadChannels: s.unreadChannels, mentionCounts: s.mentionCounts, selectChannel: s.selectChannel,
  })));
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: DRAG_ACTIVATION }));
  const [draggingId, setDraggingId] = useState<string | null>(null);

  const category = channels.find(isGamesCategory);
  const items = useMemo(() => mergeItems(
    category ? channels.filter((c) => c.parentId === category.id && c.type === "text").sort((a, b) => a.position - b.position) : [],
  ), [channels, category]);
  const collapseKey = category?.id ?? "__games__";
  const isCollapsed = collapsed.has(collapseKey);
  const dragged = items.find((it) => it.id === draggingId);

  if (GAME_CHANNELS.length === 0) return null;

  const isActive = (item: GamesItem) => (item.kind === "game" ? activeGameId === item.id : item.id === activeChannelId && !activeGameId);
  const rowProps = (item: GamesItem) => {
    const active = isActive(item);
    return {
      item,
      isActive: active,
      isUnread: item.kind === "text" && unreadChannels.has(item.id) && !active,
      mentionCount: item.kind === "text" ? (mentionCounts[item.id] ?? 0) : 0,
      onSelect: () => selectChannel(item.id),
      ...(item.kind === "text" && {
        onSettings: isOwnerOrAdmin ? () => onOverlay({ kind: "settings", channel: item.channel }) : undefined,
        onContextMenu: (e: React.MouseEvent) => {
          e.preventDefault();
          e.stopPropagation();
          onOverlay({ kind: "channelMenu", x: e.clientX, y: e.clientY, channel: item.channel });
        },
      }),
    };
  };

  async function createChannel() {
    let parentId = category?.id;
    if (!parentId) {
      try {
        const created = await api.createChannel(serverId, { name: "games", type: "category" });
        useChatStore.setState((s) => ({ channels: [...s.channels, created] }));
        parentId = created.id;
      } catch {
        return;
      }
    }
    onOverlay({ kind: "create", type: "text", parentId });
  }

  function handleDragEnd({ active, over }: DragEndEvent) {
    setDraggingId(null);
    if (!over || active.id === over.id || !category) return;
    const from = items.findIndex((it) => it.id === active.id);
    const to = items.findIndex((it) => it.id === over.id);
    if (from < 0 || to < 0) return;
    const reordered = [...items];
    reordered.splice(to, 0, ...reordered.splice(from, 1));
    saveChannelOrder(serverId, reordered.flatMap((it, position) =>
      it.kind === "text" ? [{ id: it.id, parentId: category.id, position }] : []));
  }

  // While collapsed, keep the open game page or channel visible.
  const collapsedActive = isCollapsed ? items.find(isActive) : undefined;

  return (
    <div className="channel-category-root games-section">
      <div className="channel-category-header">
        <button
          className="channel-category-toggle"
          onClick={() => onToggleCollapse(collapseKey)}
          onContextMenu={category ? (e) => {
            e.preventDefault();
            e.stopPropagation();
            onOverlay({ kind: "channelMenu", x: e.clientX, y: e.clientY, channel: category });
          } : undefined}
        >
          <ChevronRight size={12} className={`channel-chevron ${isCollapsed ? "" : "channel-chevron-open"}`} />
          <span className="channel-category-name">Games</span>
        </button>
        {isOwnerOrAdmin && (
          <button className="channel-settings-btn" onClick={createChannel} title="Create Channel">
            <Plus size={13} />
          </button>
        )}
        {isOwnerOrAdmin && category && (
          <button className="channel-settings-btn" onClick={() => onOverlay({ kind: "settings", channel: category })} title="Category Settings">
            <Settings size={13} />
          </button>
        )}
      </div>

      {!isCollapsed && (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          onDragStart={(e) => setDraggingId(String(e.active.id))}
          onDragEnd={handleDragEnd}
        >
          <SortableContext items={items.map((it) => it.id)} strategy={verticalListSortingStrategy}>
            {items.map((item) => (
              <SortableGamesRow key={item.id} {...rowProps(item)} isDragging={draggingId === item.id} canDrag={isOwnerOrAdmin} />
            ))}
          </SortableContext>
          <DragOverlay dropAnimation={null}>
            {dragged && (
              <div className="channel-drag-overlay">
                {dragged.kind === "game"
                  ? <img src={dragged.game.iconImage} alt={dragged.game.name} className="channel-game-icon" />
                  : <ChannelIcon type="text" />}
                <span>{dragged.kind === "game" ? dragged.game.name : dragged.channel.name}</span>
              </div>
            )}
          </DragOverlay>
        </DndContext>
      )}

      {collapsedActive && (
        <div className="channel-sortable-active">
          <GamesRow item={collapsedActive} isActive isUnread={false} mentionCount={0} onSelect={() => selectChannel(collapsedActive.id)} />
        </div>
      )}
    </div>
  );
}
