import { dayKey, formatDayLabel, zoneStamp } from "./time.js";

/** Consecutive messages from one person within this long of the previous one share a header. */
export const GROUP_WINDOW_MS = 5 * 60_000;

export interface GroupableMessage {
  id: string;
  senderId: string;
  createdAt: string;
}

export type ListItem<T extends GroupableMessage> =
  | { kind: "day"; key: string; label: string }
  | { kind: "unread"; key: string }
  | {
      kind: "message";
      key: string;
      message: T;
      /** First of its group: shows the avatar, name and time. Follow-ups are compact. */
      head: boolean;
    };

export interface BuildOptions<T> {
  now?: Date;
  /** Draw the unread divider before this message (and start a new group there). */
  unreadFromId?: string | null;
  /** Off for search results: every message stands alone, with no dividers. */
  grouped?: boolean;
  /** Messages that always start a group (a reply shows its quote above the header). */
  forceHead?: (message: T) => boolean;
}

/**
 * Each message's time and local day, worked out once per message object: the list is built again
 * for every message that arrives, and a long history would parse every date each time. Days are
 * local, so a new time zone starts over.
 */
let times = new WeakMap<object, { time: number; day: string }>();
let timesZone = zoneStamp();

function timeOf(message: GroupableMessage): { time: number; day: string } {
  let known = times.get(message);
  if (!known) {
    const date = new Date(message.createdAt);
    known = { time: date.getTime(), day: dayKey(date) };
    times.set(message, known);
  }
  return known;
}

/**
 * The rows of a message list: day dividers, the unread divider, and each message marked as the
 * head of a group or a follow-up. Messages must be oldest first.
 */
export function buildListItems<T extends GroupableMessage>(messages: T[], options: BuildOptions<T> = {}): ListItem<T>[] {
  const { now = new Date(), unreadFromId = null, grouped = true, forceHead } = options;
  const zone = zoneStamp();
  if (zone !== timesZone) {
    times = new WeakMap();
    timesZone = zone;
  }
  const items: ListItem<T>[] = [];
  let previous: T | null = null;
  let previousTime = 0;
  let previousDay: string | null = null;

  for (const message of messages) {
    if (!grouped) {
      items.push({ kind: "message", key: message.id, message, head: true });
      continue;
    }
    let interrupted = false;
    const { time, day } = timeOf(message);
    if (day !== previousDay) {
      items.push({ kind: "day", key: `day-${day}`, label: formatDayLabel(message.createdAt, now) });
      previousDay = day;
      interrupted = true;
    }
    if (message.id === unreadFromId) {
      items.push({ kind: "unread", key: "unread" });
      interrupted = true;
    }
    const continues = !interrupted
      && previous !== null
      && previous.senderId === message.senderId
      && time - previousTime <= GROUP_WINDOW_MS
      && !forceHead?.(message);
    items.push({ kind: "message", key: message.id, message, head: !continues });
    previous = message;
    previousTime = time;
  }
  return items;
}

/**
 * Where the unread divider goes after coming back to a channel: the first message from someone
 * else after the last one you saw (and, with `sentBy`, sent no later than that time: messages
 * arriving while you watch are not unread). Null when you saw the newest, or the last seen one
 * isn't loaded.
 */
export function firstUnreadAfter<T extends GroupableMessage>(
  messages: T[],
  lastSeenId: string | null | undefined,
  selfId: string | undefined,
  sentBy?: number,
): string | null {
  if (!lastSeenId) return null;
  const seen = messages.findIndex((m) => m.id === lastSeenId);
  if (seen < 0) return null;
  const unread = messages.slice(seen + 1).find((m) => m.senderId !== selfId);
  if (!unread || (sentBy !== undefined && new Date(unread.createdAt).getTime() > sentBy)) return null;
  return unread.id;
}
