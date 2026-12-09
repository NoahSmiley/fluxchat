import { Bell, BellOff, Copy, ExternalLink, Forward, ImageDown, Image, Link, Pencil, Pin, PinOff, Reply, SmilePlus, Trash2 } from "lucide-react";
import type { MenuEntry } from "@/components/ui/index.js";
import { openExternal } from "@/lib/tauri.js";
import { confirmLink } from "./formatting/confirmLink.js";

/**
 * The actions on a message, in one place, so the hover toolbar, its More menu, the right-click
 * menu and the keyboard shortcuts on a focused message always agree.
 */

/** Keys that act on a message focused from the keyboard (arrow keys move between messages). */
export const MESSAGE_SHORTCUTS = {
  react: "+",
  reply: "R",
  thread: "T",
  edit: "E",
  copy: "Mod+C",
  delete: "Backspace",
} as const;

export interface MessageCapabilities {
  canReact: boolean;
  canReply: boolean;
  canEdit: boolean;
  canDelete: boolean;
  hasText: boolean;
  /** A link under the pointer, for the right-click menu. */
  link?: string | null;
  /** That link shows text instead of its address ([text](url)): opening it asks first. */
  linkMasked?: boolean;
  /** An image under the pointer, for the right-click menu. */
  imageSrc?: string | null;
  /** Pins: admins pin and unpin channel messages; `pinned` offers Unpin instead. */
  canPin?: boolean;
  pinned?: boolean;
  /** Forwarding: anyone who reads a message may forward it. */
  canForward?: boolean;
  /** Threads: a channel's message can start one (or open the one it started). */
  canThread?: boolean;
  hasThread?: boolean;
  /** You follow the thread it started: Unfollow thread in place of Follow thread. */
  followingThread?: boolean;
}

/** React, edit, remove and pin show only with their handler (DMs have none of them). */
export interface MessageActionHandlers {
  react?: () => void;
  reply: () => void;
  edit?: () => void;
  copyText: () => void;
  remove?: () => void;
  /** Pins the message, or unpins it if it is pinned. */
  togglePin?: () => void;
  /** Opens the Forward dialog for it. */
  forward?: () => void;
  /** Starts a thread from it, or opens the one it started. */
  thread?: () => void;
  /** Follows the thread it started, or stops following it. */
  toggleFollow?: () => void;
}

function saveImage(src: string) {
  const a = document.createElement("a");
  a.href = src;
  a.download = "";
  a.click();
}

/**
 * The message's menu. `besideToolbar`: opened from the toolbar's More, it leaves out what the
 * toolbar itself offers (react, reply, thread, edit); the right-click menu has everything, in the
 * toolbar's order.
 */
export function messageMenuEntries(caps: MessageCapabilities, on: MessageActionHandlers, { besideToolbar = false } = {}): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (!besideToolbar) {
    if (caps.canReact && on.react) entries.push({ label: "Add reaction", icon: <SmilePlus />, shortcut: MESSAGE_SHORTCUTS.react, onClick: on.react });
    // In a channel a reply goes in the message's thread: one entry for both.
    if (caps.canThread && on.thread) {
      entries.push({ label: "Reply in thread", icon: <Reply />, shortcut: MESSAGE_SHORTCUTS.reply, onClick: on.thread });
    } else if (caps.canReply) {
      entries.push({ label: "Reply", icon: <Reply />, shortcut: MESSAGE_SHORTCUTS.reply, onClick: on.reply });
    }
  }
  // Following the thread it started: not on the toolbar, so in its More as well.
  if (caps.canThread && caps.hasThread && on.toggleFollow) {
    entries.push(caps.followingThread
      ? { label: "Unfollow thread", icon: <BellOff />, onClick: on.toggleFollow }
      : { label: "Follow thread", icon: <Bell />, onClick: on.toggleFollow });
  }
  if (!besideToolbar && caps.canEdit && on.edit) {
    entries.push({ label: "Edit message", icon: <Pencil />, shortcut: MESSAGE_SHORTCUTS.edit, onClick: on.edit });
  }
  // Forwarding and pins: not on the toolbar, so in its More menu as well.
  if (caps.canForward && on.forward) entries.push({ label: "Forward", icon: <Forward />, onClick: on.forward });
  if (caps.canPin && on.togglePin) {
    entries.push(caps.pinned
      ? { label: "Unpin message", icon: <PinOff />, onClick: on.togglePin }
      : { label: "Pin message", icon: <Pin />, onClick: on.togglePin });
  }

  const copy: MenuEntry[] = [];
  if (caps.hasText) copy.push({ label: "Copy text", icon: <Copy />, shortcut: MESSAGE_SHORTCUTS.copy, onClick: on.copyText });
  if (caps.link) {
    const link = caps.link;
    copy.push(
      { label: "Copy link", icon: <Link />, onClick: () => navigator.clipboard.writeText(link) },
      { label: "Open link", icon: <ExternalLink />, onClick: () => (caps.linkMasked ? confirmLink(link) : void openExternal(link)) },
    );
  }
  if (caps.imageSrc) {
    const src = caps.imageSrc;
    copy.push(
      { label: "Open image", icon: <Image />, onClick: () => void openExternal(src) },
      { label: "Save image", icon: <ImageDown />, onClick: () => saveImage(src) },
    );
  }
  if (copy.length > 0) {
    if (entries.length > 0) entries.push({ type: "separator" });
    entries.push(...copy);
  }

  if (caps.canDelete && on.remove) {
    if (entries.length > 0) entries.push({ type: "separator" });
    entries.push({ label: "Delete message", icon: <Trash2 />, shortcut: MESSAGE_SHORTCUTS.delete, danger: true, onClick: on.remove });
  }
  return entries;
}

/** The shortcut for a key event on a focused message, if any. */
export function shortcutFor(e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean }, mac: boolean):
  keyof typeof MESSAGE_SHORTCUTS | null {
  const mod = mac ? e.metaKey : e.ctrlKey;
  if (mod && !e.altKey && e.key.toLowerCase() === "c") return "copy";
  if (e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key === "+" || e.key === "=") return "react";
  if (e.key.toLowerCase() === "r") return "reply";
  if (e.key.toLowerCase() === "t") return "thread";
  if (e.key.toLowerCase() === "e") return "edit";
  if (e.key === "Backspace" || e.key === "Delete") return "delete";
  return null;
}
