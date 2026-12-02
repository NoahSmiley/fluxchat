import type { Channel, ReorderItem } from "@/types/shared.js";

const COLLAPSED_CATEGORIES_KEY = "flux-collapsed-categories";
const COLLAPSED_ROOMS_KEY = "flux-collapsed-rooms";

function loadIds(key: string): Set<string> {
  try {
    const raw = localStorage.getItem(key);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function saveIds(key: string, ids: Set<string>) {
  localStorage.setItem(key, JSON.stringify([...ids]));
}

export const loadCollapsed = () => loadIds(COLLAPSED_CATEGORIES_KEY);
export const saveCollapsed = (ids: Set<string>) => saveIds(COLLAPSED_CATEGORIES_KEY, ids);
export const loadCollapsedRooms = () => loadIds(COLLAPSED_ROOMS_KEY);
export const saveCollapsedRooms = (ids: Set<string>) => saveIds(COLLAPSED_ROOMS_KEY, ids);

export interface TreeNode {
  channel: Channel;
  children: TreeNode[];
  depth: number;
  /** Shown only because it leads to the active channel inside a collapsed category. */
  pinned?: boolean;
}

const byPosition = (a: Channel, b: Channel) => a.position - b.position;
const isCategory = (c: Channel) => c.type === "category";

/** Within a parent, channels come before categories, each group by position. */
function siblingOrder(siblings: Channel[]): Channel[] {
  const sorted = [...siblings].sort(byPosition);
  return [...sorted.filter((c) => !isCategory(c)), ...sorted.filter(isCategory)];
}

export function buildTree(channels: Channel[]): TreeNode[] {
  const byParent = new Map<string | null, Channel[]>();
  for (const channel of channels) {
    const siblings = byParent.get(channel.parentId) ?? [];
    siblings.push(channel);
    byParent.set(channel.parentId, siblings);
  }

  function build(parentId: string | null, depth: number): TreeNode[] {
    return siblingOrder(byParent.get(parentId) ?? []).map((channel) => ({
      channel,
      children: isCategory(channel) ? build(channel.id, depth + 1) : [],
      depth,
    }));
  }
  return build(null, 0);
}

/** Path from `nodes` down to the active channel, with the categories on the way marked pinned. */
function findActivePath(nodes: TreeNode[], activeChannelId: string): TreeNode[] | null {
  for (const node of nodes) {
    if (node.channel.id === activeChannelId) return [node];
    if (isCategory(node.channel)) {
      const path = findActivePath(node.children, activeChannelId);
      if (path) return [{ ...node, pinned: true }, ...path];
    }
  }
  return null;
}

/** Visible rows: collapsed categories hide their children, except the path to the active channel. */
export function flattenTree(nodes: TreeNode[], collapsed: Set<string>, activeChannelId?: string | null): TreeNode[] {
  const result: TreeNode[] = [];
  const seen = new Set<string>();
  const add = (node: TreeNode) => {
    if (seen.has(node.channel.id)) return false;
    seen.add(node.channel.id);
    result.push(node);
    return true;
  };

  function walk(level: TreeNode[]) {
    for (const node of level) {
      if (!add(node) || !isCategory(node.channel)) continue;
      if (!collapsed.has(node.channel.id)) walk(node.children);
      else if (activeChannelId) findActivePath(node.children, activeChannelId)?.forEach(add);
    }
  }
  walk(nodes);
  return result;
}

/**
 * New parent/position of every channel affected by dropping `activeId` on `overId`
 * (or into `intoCategoryId` after hovering it), or [] when the drop changes nothing.
 * `channels` are the tree's channels: no voice channels or rooms.
 */
export function computeReorder(
  channels: Channel[],
  activeId: string,
  overId: string,
  intoCategoryId: string | null,
): ReorderItem[] {
  const active = channels.find((c) => c.id === activeId);
  const over = channels.find((c) => c.id === overId);
  if (!active || !over || activeId === overId) return [];

  let parentId = intoCategoryId && intoCategoryId !== activeId ? intoCategoryId : over.parentId;
  const parent = parentId ? channels.find((c) => c.id === parentId) : undefined;
  if (parentId && (!parent || !isCategory(parent))) parentId = null;
  if (parentId && isCategory(active)) {
    // A category can't move into itself or one of its descendants.
    for (let id: string | null = parentId; id; id = channels.find((c) => c.id === id)?.parentId ?? null) {
      if (id === activeId) {
        parentId = null;
        break;
      }
    }
  }

  const childrenOf = (id: string | null) => channels.filter((c) => c.parentId === id && c.id !== activeId);
  const numbered = (ordered: Channel[], parent: string | null) =>
    ordered.map((c, position) => ({ id: c.id, parentId: parent, position }));

  if (active.parentId !== parentId) {
    return [
      ...numbered(siblingOrder([...childrenOf(parentId), active]), parentId),
      ...numbered(siblingOrder(childrenOf(active.parentId)), active.parentId),
    ];
  }

  // Same parent: move within the active channel's group (channels or categories).
  const siblings = channels.filter((c) => c.parentId === parentId).sort(byPosition);
  const group = siblings.filter((c) => isCategory(c) === isCategory(active));
  const from = group.findIndex((c) => c.id === activeId);
  const to = group.findIndex((c) => c.id === overId);
  if (to < 0) return [];
  group.splice(to, 0, ...group.splice(from, 1));
  const others = siblings.filter((c) => isCategory(c) !== isCategory(active));
  return numbered(isCategory(active) ? [...others, ...group] : [...group, ...others], parentId);
}
