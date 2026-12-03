import type { CSSProperties, MouseEvent, ReactNode } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { BellOff, ChevronRight, Folder, Settings, Volume2 } from "lucide-react";
import type { Channel, ChannelType } from "@/types/shared.js";
import type { TreeNode } from "@/lib/channel-tree.js";
import { Badge, IconButton } from "@/components/ui/index.js";

const INDENT_PX = 12;

/** Long-press to drag, so plain clicks and small pointer jitter still select channels. */
export const DRAG_ACTIVATION = { delay: 500, tolerance: 5 };

/** Text channels go by their names alone; only voice channels and categories get an icon. */
export function ChannelIcon({ type }: { type: ChannelType }) {
  if (type === "text") return null;
  const Icon = type === "voice" ? Volume2 : Folder;
  return <Icon className="channel-row-icon" aria-hidden="true" />;
}

type DragListeners = ReturnType<typeof useSortable>["listeners"];

/**
 * The slot around a row. It is the sortable node (so a row moving aside during a drag moves with
 * its slot), and it folds away (height and fade) when the row's category collapses. Hidden rows
 * stay mounted so they can unfold the same way. The fold's transition lives in CSS
 * (--channel-fold); a sorting transition from dnd-kit is added to it, not put in its place.
 */
function RowSlot({ id, hidden, kind, children }: {
  id: string;
  hidden: boolean;
  kind: "channel" | "category";
  children: (dragging: boolean, listeners: DragListeners) => ReactNode;
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id, disabled: hidden });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    ...(transition && { transition: `${transition}, var(--channel-fold)` }),
  };
  return (
    <div
      ref={setNodeRef}
      style={style}
      className="channel-slot"
      data-kind={kind}
      data-hidden={hidden || undefined}
      aria-hidden={hidden || undefined}
      inert={hidden}
    >
      <div className="channel-slot-clip">{children(isDragging, listeners)}</div>
    </div>
  );
}

export function SortableChannelItem({
  node, hidden, isActive, isUnread, mentionCount, isMuted, isCollapsed, isOwnerOrAdmin, isDropTarget,
  onToggleCollapse, onSelect, onSettings, onContextMenu,
}: {
  node: TreeNode;
  /** Inside a collapsed category. */
  hidden: boolean;
  isActive: boolean;
  isUnread: boolean;
  mentionCount: number;
  isMuted: boolean;
  isCollapsed: boolean;
  isOwnerOrAdmin: boolean;
  isDropTarget: boolean;
  onToggleCollapse: () => void;
  onSelect: () => void;
  onSettings: () => void;
  onContextMenu: (e: MouseEvent, channel: Channel) => void;
}) {
  const { channel, depth, pinned = false } = node;
  // Only admins drag; a category shown only as the way to the open channel stays put.
  const canDrag = isOwnerOrAdmin && !pinned && !hidden;
  const indent = { "--channel-indent": `${depth * INDENT_PX}px` } as CSSProperties;
  const openContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onContextMenu(e, channel);
  };

  if (channel.type === "category") {
    return (
      <RowSlot id={channel.id} hidden={hidden} kind="category">
        {(dragging, listeners) => (
          <div
            style={indent}
            {...(canDrag ? listeners : {})}
            className="channel-category"
            data-drop-target={isDropTarget || undefined}
            data-dragging={dragging || undefined}
            data-muted={isMuted || undefined}
          >
            <button
              type="button"
              className="channel-category-toggle"
              aria-expanded={pinned ? undefined : !isCollapsed}
              onClick={pinned ? undefined : onToggleCollapse}
              onContextMenu={openContextMenu}
              data-pinned={pinned || undefined}
            >
              <ChevronRight className="channel-category-chevron" aria-hidden="true" />
              <span className="channel-category-name type-2xs">{channel.name}</span>
            </button>
            {isMuted && <BellOff className="channel-row-muted" aria-hidden="true" />}
            {isOwnerOrAdmin && !pinned && (
              <IconButton size="sm" label="Edit category" icon={<Settings />} className="channel-row-action" onClick={onSettings} />
            )}
          </div>
        )}
      </RowSlot>
    );
  }

  return (
    <RowSlot id={channel.id} hidden={hidden} kind="channel">
      {(dragging, listeners) => (
        <div
          style={indent}
          {...(canDrag ? listeners : {})}
          className="channel-row"
          data-active={isActive || undefined}
          data-unread={(isUnread && !isMuted) || undefined}
          data-muted={isMuted || undefined}
          data-dragging={dragging || undefined}
        >
          <button
            type="button"
            className="channel-row-main channel-item"
            aria-current={isActive ? "page" : undefined}
            aria-label={`${channel.name}${isUnread ? ", unread" : ""}${mentionCount > 0 ? `, ${mentionCount} mentions` : ""}${isMuted ? ", muted" : ""}`}
            onClick={onSelect}
            onContextMenu={openContextMenu}
          >
            <ChannelIcon type={channel.type} />
            <span className="channel-row-name">{channel.name}</span>
          </button>
          {isMuted && mentionCount === 0 && <BellOff className="channel-row-muted" aria-hidden="true" />}
          {mentionCount > 0 && <Badge count={mentionCount} tone="mention" className="channel-row-badge" />}
          {isOwnerOrAdmin && (
            <IconButton size="sm" label="Edit channel" icon={<Settings />} className="channel-row-action" onClick={onSettings} />
          )}
        </div>
      )}
    </RowSlot>
  );
}
