import type { MouseEvent } from "react";
import { Ellipsis, Pencil, Reply, SmilePlus } from "lucide-react";
import { IconButton } from "@/components/ui/index.js";
import { MESSAGE_SHORTCUTS, type MessageCapabilities } from "./messageActions.js";

/**
 * The floating toolbar on a hovered message: react, reply, edit (your own), and More, which opens
 * the rest of the right-click menu.
 */
export function MessageToolbar({ caps, menuOpen, onReact, onReply, onEdit, onMore }: {
  caps: MessageCapabilities;
  menuOpen: boolean;
  /** React and edit show only with their handler (DMs have neither). */
  onReact?: (anchor: HTMLElement) => void;
  onReply: () => void;
  onEdit?: () => void;
  /** More shows only with its handler: when its menu would have something the toolbar doesn't. */
  onMore?: (anchor: HTMLElement) => void;
}) {
  const anchor = (handler: (el: HTMLElement) => void) => (e: MouseEvent<HTMLButtonElement>) => handler(e.currentTarget);
  return (
    <div className="msg-toolbar" role="toolbar" aria-label="Message actions">
      {caps.canReact && onReact && (
        <IconButton label="Add reaction" shortcut={MESSAGE_SHORTCUTS.react} icon={<SmilePlus />} size="sm" onClick={anchor(onReact)} />
      )}
      {caps.canReply && (
        <IconButton label="Reply" shortcut={MESSAGE_SHORTCUTS.reply} icon={<Reply />} size="sm" onClick={onReply} />
      )}
      {caps.canEdit && onEdit && (
        <IconButton label="Edit" shortcut={MESSAGE_SHORTCUTS.edit} icon={<Pencil />} size="sm" onClick={onEdit} />
      )}
      {onMore && (
        <IconButton
          label="More"
          icon={<Ellipsis />}
          size="sm"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={anchor(onMore)}
        />
      )}
    </div>
  );
}
