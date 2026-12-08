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

/** A list as last built: what the next build of it may extend. */
interface Built {
  messages: readonly GroupableMessage[];
  /** How many of them it was built from (a list a caller grew in place is still told apart). */
  count: number;
  items: ListItem<GroupableMessage>[];
  unreadFromId: string | null;
  grouped: boolean;
  forceHead: ((message: never) => boolean) | undefined;
  /** The local day it was built on: day dividers read "Today" and "Yesterday" from it. */
  today: string;
  zone: string;
}
/**
 * The last few lists built (the channel's, an open thread's, search results), each found by its
 * first message. Only the latest build of each is kept: older pages loading above make a list with
 * another first message, and keeping every one of those would keep a copy of the history per page.
 */
const builds: Built[] = [];
const MAX_BUILDS = 4;

/**
 * The rows of a message list: day dividers, the unread divider, and each message marked as the
 * head of a group or a follow-up. Messages must be oldest first.
 *
 * A list that only grew at its end since it was last built (messages arriving) is built on from
 * the rows it had: the rows before stay the very same objects, and each new message costs the same
 * however long the history above it. That holds while nothing else changed: the same messages
 * before (the same objects), the same unread divider, the same `forceHead` (pass a stable one), the
 * same day and time zone.
 */
export function buildListItems<T extends GroupableMessage>(messages: T[], options: BuildOptions<T> = {}): ListItem<T>[] {
  const { now = new Date(), unreadFromId = null, grouped = true, forceHead } = options;
  const zone = zoneStamp();
  if (zone !== timesZone) {
    times = new WeakMap();
    timesZone = zone;
  }
  const today = dayKey(now);
  const last = messages.length > 0 ? builds.find((b) => b.messages[0] === messages[0]) : undefined;
  const extend = !!last && last.unreadFromId === unreadFromId && last.grouped === grouped
    && last.forceHead === forceHead && last.today === today && last.zone === zone
    && last.count <= messages.length && sameStart(last.messages, last.count, messages);
  const items: ListItem<T>[] = extend ? (last.items.slice() as ListItem<T>[]) : [];
  let previous: T | null = extend && last.count > 0 ? (last.messages[last.count - 1] as T) : null;
  let previousTime = previous ? timeOf(previous).time : 0;
  let previousDay: string | null = previous ? timeOf(previous).day : null;

  for (let i = extend ? last.count : 0; i < messages.length; i++) {
    const message = messages[i];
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
  if (messages.length > 0) {
    const at = builds.findIndex((b) => b.messages[0] === messages[0]);
    if (at >= 0) builds.splice(at, 1);
    builds.unshift({ messages, count: messages.length, items, unreadFromId, grouped, forceHead: forceHead as Built["forceHead"], today, zone });
    builds.length = Math.min(builds.length, MAX_BUILDS);
  }
  return items;
}

/** Whether `longer` starts with the very messages of the first `count` of `shorter`. */
function sameStart(shorter: readonly object[], count: number, longer: readonly object[]): boolean {
  for (let i = count - 1; i >= 0; i--) if (shorter[i] !== longer[i]) return false;
  return true;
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
  // From the newest back: the last one seen is near the end (this runs for every arrival).
  let seen = messages.length - 1;
  while (seen >= 0 && messages[seen].id !== lastSeenId) seen--;
  if (seen < 0) return null;
  let unread: T | undefined;
  for (let i = seen + 1; i < messages.length && !unread; i++) if (messages[i].senderId !== selfId) unread = messages[i];
  if (!unread || (sentBy !== undefined && new Date(unread.createdAt).getTime() > sentBy)) return null;
  return unread.id;
}
