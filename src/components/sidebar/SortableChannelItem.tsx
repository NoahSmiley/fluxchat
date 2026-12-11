import { useState, type CSSProperties, type MouseEvent, type ReactNode } from "react";
import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { BellOff, ChevronRight, Folder, Settings, Volume2 } from "lucide-react";
import type { Channel, ChannelType } from "@/types/shared.js";
import type { TreeNode } from "@/lib/channel-tree.js";
import { Appear, Badge, IconButton } from "@/components/ui/index.js";

const INDENT_PX = 12;

/** Long-press to drag, so plain clicks and small pointer jitter still select channels. */
export const DRAG_ACTIVATION = { delay: 500, tolerance: 5 };

/** Text channels go by their names alone; only voice channels and categories get an icon. */
export function ChannelIcon({ type }: { type: ChannelType }) {
  if (type === "text") return null;
  const Icon = type === "voice" ? Volume2 : Folder;
  return <Icon className="channel-row-icon" aria-hidden="true" />;
}

/**
 * Whether `on` turned on while this was mounted: what a row opens with lands as it is, and only
 * what changes after moves (the unread mark pops in as a message comes, not as the sidebar opens).
 */
function useTurnedOn(on: boolean): boolean {
  const [wasOff, setWasOff] = useState(!on);
  if (!on && !wasOff) setWasOff(true);
  return on && wasOff;
}

export function SortableChannelItem({
  node, isActive, isUnread, mentionCount, isMuted, isCollapsed, isOwnerOrAdmin, isDropTarget,
  onToggleCollapse, onSelect, onSettings, onContextMenu, children,
}: {
  node: TreeNode;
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
  /** Under the row, in its slot (a channel's threads): they come, go and move with it. */
  children?: ReactNode;
}) {
  const { channel, depth, pinned = false } = node;
  /*
   * The row's slot is the sortable node (so a row moving aside during a drag moves with its slot),
   * and what ChannelTree's flow moves as rows come and go (`data-glide`) when a category collapses
   * or expands.
   */
  const { listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: channel.id });
  const unread = isUnread && !isMuted;
  const unreadArrived = useTurnedOn(unread);
  const row = {
    style: { "--channel-indent": `${depth * INDENT_PX}px` } as CSSProperties,
    // Only admins drag; a category shown only as the way to the open channel stays put.
    ...(isOwnerOrAdmin && !pinned ? listeners : {}),
    "data-dragging": isDragging || undefined,
    "data-muted": isMuted || undefined,
  };
  const openContextMenu = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onContextMenu(e, channel);
  };

  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      className="channel-slot"
      data-kind={channel.type === "category" ? "category" : "channel"}
      data-glide=""
    >
      <div className="channel-slot-clip">
        {channel.type === "category" ? (
          <div {...row} className="channel-category" data-drop-target={isDropTarget || undefined}>
            <button
              type="button"
              className="channel-category-toggle"
              aria-expanded={pinned ? undefined : !isCollapsed}
              onClick={pinned ? undefined : onToggleCollapse}
              onContextMenu={openContextMenu}
              data-pinned={pinned || undefined}
            >
              <ChevronRight className="channel-category-chevron" aria-hidden="true" />
              <span className="channel-category-name type-2xs truncate">{channel.name}</span>
            </button>
            {isMuted && <BellOff className="channel-row-muted" aria-hidden="true" />}
            {isOwnerOrAdmin && !pinned && (
              <IconButton size="sm" label="Edit category" icon={<Settings />} className="channel-row-action" onClick={onSettings} />
            )}
          </div>
        ) : (
          <div {...row} className="channel-row" data-active={isActive || undefined} data-unread={unread || undefined} data-unread-arrived={unreadArrived || undefined}>
            <button
              type="button"
              className="channel-row-main"
              aria-current={isActive ? "page" : undefined}
              aria-label={`${channel.name}${isUnread ? ", unread" : ""}${mentionCount > 0 ? `, ${mentionCount} mentions` : ""}${isMuted ? ", muted" : ""}`}
              onClick={onSelect}
              onContextMenu={openContextMenu}
            >
              <ChannelIcon type={channel.type} />
              <span className="channel-row-name truncate">{channel.name}</span>
            </button>
            {isMuted && mentionCount === 0 && <BellOff className="channel-row-muted" aria-hidden="true" />}
            {/* It pops in as a mention comes, rolls as more do, and shrinks away once read. */}
            <Appear show={mentionCount > 0}>
              <Badge count={mentionCount} tone="mention" className="channel-row-badge ui-pop" />
            </Appear>
            {isOwnerOrAdmin && (
              <IconButton size="sm" label="Edit channel" icon={<Settings />} className="channel-row-action" onClick={onSettings} />
            )}
          </div>
        )}
        {children}
      </div>
    </div>
  );
}
