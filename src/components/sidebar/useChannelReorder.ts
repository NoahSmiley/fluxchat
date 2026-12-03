import { useRef, useState } from "react";
import type { DragEndEvent, DragOverEvent, DragStartEvent } from "@dnd-kit/core";
import type { ReorderItem } from "@/types/shared.js";
import * as api from "@/lib/api/index.js";
import { computeReorder, type TreeNode } from "@/lib/channel-tree.js";
import { useChatStore } from "@/stores/chat/index.js";

/** Hovering a category this long arms "drop into it" instead of "drop beside it". */
const DROP_INTO_CATEGORY_DWELL_MS = 1000;

/** Saves a new channel order, optimistically; on failure the server's order is reloaded. */
export async function saveChannelOrder(serverId: string, items: ReorderItem[]) {
  if (items.length === 0) return;
  const byId = new Map(items.map((item) => [item.id, item]));
  useChatStore.setState((s) => ({
    channels: s.channels.map((c) => {
      const item = byId.get(c.id);
      return item ? { ...c, parentId: item.parentId, position: item.position } : c;
    }),
  }));
  try {
    await api.reorderChannels(serverId, items);
  } catch {
    useChatStore.setState({ channels: await api.getChannels(serverId) });
  }
}

/** Drag state and dnd-kit handlers for reordering the channel tree. */
export function useChannelReorder(flatList: TreeNode[], serverId: string) {
  const [activeId, setActiveId] = useState<string | null>(null);
  const [dropTargetCategoryId, setDropTargetCategoryId] = useState<string | null>(null);
  const dwellRef = useRef<{ categoryId: string; timer: ReturnType<typeof setTimeout> } | null>(null);
  // Mirrors dropTargetCategoryId for the handlers, which run outside render.
  const dropIntoRef = useRef<string | null>(null);

  function clearDropTarget() {
    if (dwellRef.current) clearTimeout(dwellRef.current.timer);
    dwellRef.current = null;
    dropIntoRef.current = null;
    setDropTargetCategoryId(null);
  }

  function onDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
    clearDropTarget();
  }

  function onDragOver({ active, over }: DragOverEvent) {
    const activeIndex = flatList.findIndex((n) => n.channel.id === active.id);
    const overIndex = over ? flatList.findIndex((n) => n.channel.id === over.id) : -1;
    if (activeIndex < 0 || overIndex < 0) return clearDropTarget();

    const overNode = flatList[overIndex];
    // Keep an armed category until the pointer reaches another one.
    if (overNode.channel.type !== "category" || overNode.channel.id === active.id) return;

    // Dragging upward lands on the row below the category above, so arm that one.
    const above = overIndex > 0 && activeIndex > overIndex ? flatList[overIndex - 1] : undefined;
    const categoryId = above?.channel.type === "category" && above.channel.id !== active.id ? above.channel.id : overNode.channel.id;

    if (dropIntoRef.current === categoryId) return;
    if (dropIntoRef.current) {
      dropIntoRef.current = null;
      setDropTargetCategoryId(null);
    }
    if (dwellRef.current?.categoryId === categoryId) return;
    if (dwellRef.current) clearTimeout(dwellRef.current.timer);
    dwellRef.current = {
      categoryId,
      timer: setTimeout(() => {
        dropIntoRef.current = categoryId;
        setDropTargetCategoryId(categoryId);
      }, DROP_INTO_CATEGORY_DWELL_MS),
    };
  }

  function onDragEnd({ active, over }: DragEndEvent) {
    const intoCategoryId = dropIntoRef.current;
    setActiveId(null);
    clearDropTarget();
    if (!over) return;
    // Read the store, not the render's props: a quick second drag may start before re-render.
    const channels = useChatStore.getState().channels.filter((c) => !c.isRoom && c.type !== "voice");
    saveChannelOrder(serverId, computeReorder(channels, String(active.id), String(over.id), intoCategoryId));
  }

  function onDragCancel() {
    setActiveId(null);
    clearDropTarget();
  }

  return { activeId, dropTargetCategoryId, onDragStart, onDragOver, onDragEnd, onDragCancel };
}
