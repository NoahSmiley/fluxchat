import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { MessageSquareText, Volume2, Settings, ChevronRight, Folder } from "lucide-react";
import type { Channel, ChannelType } from "@/types/shared.js";
import type { TreeNode } from "@/lib/channel-tree.js";

const INDENT_PX = 12;

/** Long-press to drag, so plain clicks and small pointer jitter still select channels. */
export const DRAG_ACTIVATION = { delay: 500, tolerance: 5 };

export function ChannelIcon({ type, size = 14 }: { type: ChannelType; size?: number }) {
  const Icon = type === "text" ? MessageSquareText : type === "voice" ? Volume2 : Folder;
  return <Icon size={size} className="channel-type-icon" />;
}

/** dnd-kit wiring for a sortable row; only admins get the drag listeners. */
export function useSortableRow(id: string, canDrag: boolean, isDragging: boolean, extraStyle?: React.CSSProperties) {
  const { attributes, listeners, setNodeRef, transform, transition } = useSortable({ id });
  return {
    ref: setNodeRef,
    style: { transform: CSS.Transform.toString(transform), transition, opacity: isDragging ? 0.4 : 1, ...extraStyle },
    ...attributes,
    ...(canDrag ? listeners : {}),
  };
}

export function SortableChannelItem({
  node,
  isActive,
  isUnread,
  mentionCount,
  isMuted,
  isCollapsed,
  isOwnerOrAdmin,
  isDragging,
  isDropTarget,
  onToggleCollapse,
  onSelect,
  onSettings,
  onContextMenu,
}: {
  node: TreeNode;
  isActive: boolean;
  isUnread: boolean;
  mentionCount: number;
  isMuted: boolean;
  isCollapsed: boolean;
  isOwnerOrAdmin: boolean;
  isDragging: boolean;
  isDropTarget: boolean;
  onToggleCollapse: () => void;
  onSelect: () => void;
  onSettings: () => void;
  onContextMenu: (e: React.MouseEvent, channel: Channel) => void;
}) {
  const { channel, depth, pinned = false } = node;
  const row = useSortableRow(channel.id, isOwnerOrAdmin && !pinned, isDragging, {
    paddingLeft: depth * INDENT_PX,
    "--ch-indent": `${depth * INDENT_PX}px`,
  } as React.CSSProperties);
  const openContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onContextMenu(e, channel);
  };

  if (channel.type === "category") {
    const headerClass = [
      "channel-category-header",
      depth === 0 && "channel-category-root",
      isDropTarget && "channel-category-drop-target",
      isMuted && "channel-muted",
    ].filter(Boolean).join(" ");
    return (
      <div {...row}>
        <div className={headerClass}>
          <button
            className="channel-category-toggle"
            onClick={pinned ? undefined : onToggleCollapse}
            onContextMenu={openContextMenu}
            style={pinned ? { cursor: "default" } : undefined}
          >
            <ChevronRight
              size={12}
              className={`channel-chevron ${pinned ? "channel-chevron-hidden" : isCollapsed ? "" : "channel-chevron-open"}`}
            />
            <span className="channel-category-name">{channel.name}</span>
          </button>
          {isOwnerOrAdmin && !pinned && (
            <button className="channel-settings-btn" onClick={onSettings} title="Category Settings">
              <Settings size={13} />
            </button>
          )}
        </div>
      </div>
    );
  }

  const wrapperClass = [
    "channel-item-wrapper",
    isUnread && "channel-item-has-unread",
    mentionCount > 0 && "channel-item-has-mention",
    isMuted && "channel-muted",
  ].filter(Boolean).join(" ");
  return (
    <div {...row} className={isActive ? "channel-sortable-active" : undefined}>
      <div className={wrapperClass}>
        <button
          className={`channel-item ${isActive ? "active" : ""} ${isUnread ? "unread" : ""}`}
          onClick={onSelect}
          onContextMenu={openContextMenu}
        >
          <ChannelIcon type={channel.type} />
          <span className="channel-item-name">{channel.name}</span>
        </button>
        {isOwnerOrAdmin && (
          <button className="channel-settings-btn" onClick={onSettings} title="Channel Settings">
            <Settings size={13} />
          </button>
        )}
        {mentionCount > 0 && <span className="channel-mention-badge">{mentionCount}</span>}
      </div>
    </div>
  );
}
