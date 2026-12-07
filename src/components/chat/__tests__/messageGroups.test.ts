import { describe, expect, it } from "vitest";
import { buildListItems, firstUnreadAfter, GROUP_WINDOW_MS } from "../messageGroups.js";
import { formatClock, formatDayLabel } from "../time.js";

const NOW = new Date(2026, 11, 3, 15, 0);
const at = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute).toISOString();
const msg = (id: string, senderId: string, createdAt: string) => ({ id, senderId, createdAt });

describe("buildListItems", () => {
  it("groups one person's messages within five minutes", () => {
    const items = buildListItems([
      msg("a", "tim", at(3, 9, 0)),
      msg("b", "tim", at(3, 9, 4)),
      msg("c", "tim", at(3, 9, 8)),
      msg("d", "maya", at(3, 9, 9)),
    ], { now: NOW });
    expect(items.map((i) => (i.kind === "message" ? `${i.key}:${i.head ? "head" : "follow"}` : i.kind)))
      .toEqual(["day", "a:head", "b:follow", "c:follow", "d:head"]);
  });

  it("starts a new group after a gap longer than the window", () => {
    const start = new Date(2026, 11, 3, 9, 0).getTime();
    const items = buildListItems([
      msg("a", "tim", new Date(start).toISOString()),
      msg("b", "tim", new Date(start + GROUP_WINDOW_MS + 1).toISOString()),
    ], { now: NOW });
    expect(items.filter((i) => i.kind === "message").map((i) => i.kind === "message" && i.head)).toEqual([true, true]);
  });

  it("puts a divider before each day and breaks groups there", () => {
    const items = buildListItems([
      msg("a", "tim", at(2, 23, 58)),
      msg("b", "tim", at(3, 0, 1)),
    ], { now: NOW });
    expect(items.map((i) => (i.kind === "day" ? i.label : i.kind === "message" ? i.head : i.kind)))
      .toEqual(["Yesterday", true, "Today", true]);
  });

  it("draws the unread divider before a message and starts a group there", () => {
    const items = buildListItems([
      msg("a", "tim", at(3, 9, 0)),
      msg("b", "tim", at(3, 9, 1)),
    ], { now: NOW, unreadFromId: "b" });
    expect(items.map((i) => i.kind)).toEqual(["day", "message", "unread", "message"]);
    expect(items[3].kind === "message" && items[3].head).toBe(true);
  });

  it("lets a message force its own head (replies)", () => {
    const items = buildListItems([
      msg("a", "tim", at(3, 9, 0)),
      msg("b", "tim", at(3, 9, 1)),
    ], { now: NOW, forceHead: (m) => m.id === "b" });
    expect(items.filter((i) => i.kind === "message").every((i) => i.kind === "message" && i.head)).toBe(true);
  });

  it("leaves search results ungrouped and undivided", () => {
    const items = buildListItems([msg("a", "tim", at(3, 9, 0)), msg("b", "tim", at(3, 9, 1))], { now: NOW, grouped: false });
    expect(items.map((i) => i.kind)).toEqual(["message", "message"]);
  });
});

describe("firstUnreadAfter", () => {
  const list = [msg("a", "me", at(3, 9, 0)), msg("b", "me", at(3, 9, 1)), msg("c", "tim", at(3, 9, 2)), msg("d", "tim", at(3, 9, 3))];

  it("is the first message from someone else after the last one seen", () => {
    expect(firstUnreadAfter(list, "a", "me")).toBe("c");
  });

  it("is null when the newest was seen, or the last seen isn't loaded", () => {
    expect(firstUnreadAfter(list, "d", "me")).toBeNull();
    expect(firstUnreadAfter(list, "zz", "me")).toBeNull();
    expect(firstUnreadAfter(list, undefined, "me")).toBeNull();
  });

  it("ignores messages sent after you opened the channel", () => {
    expect(firstUnreadAfter(list, "b", "me", new Date(at(3, 9, 1)).getTime())).toBeNull();
  });
});

describe("time", () => {
  it("reads the clock as 3:41 PM", () => {
    expect(formatClock(new Date(2026, 11, 3, 15, 41), "en-US")).toBe("3:41 PM");
  });

  it("names days: Today, Yesterday, a weekday and date, a full date in other years", () => {
    expect(formatDayLabel(new Date(2026, 11, 3, 1), NOW, "en-US")).toBe("Today");
    expect(formatDayLabel(new Date(2026, 11, 2, 23), NOW, "en-US")).toBe("Yesterday");
    expect(formatDayLabel(new Date(2026, 10, 30, 12), NOW, "en-US")).toBe("Monday, November 30");
    expect(formatDayLabel(new Date(2025, 10, 30, 12), NOW, "en-US")).toBe("November 30, 2025");
  });

  it("follows the computer into another time zone, even one with today's offset", () => {
    const was = process.env.TZ;
    try {
      // Phoenix and Denver are both seven hours behind in winter; only Denver moves in summer.
      process.env.TZ = "America/Phoenix";
      const late = msg("a", "u1", "2026-07-15T06:30:00Z");
      const dayOf = () => buildListItems([late], { now: new Date(late.createdAt) })[0];
      expect(formatClock("2026-07-15T18:00:00Z", "en-US")).toBe("11:00 AM");
      expect(dayOf()).toMatchObject({ key: "day-2026-07-14" });
      process.env.TZ = "America/Denver";
      expect(formatClock("2026-07-15T18:00:00Z", "en-US")).toBe("12:00 PM");
      expect(dayOf()).toMatchObject({ key: "day-2026-07-15" });
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });
});
