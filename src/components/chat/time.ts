/**
 * How chat writes times. Messages show the clock ("3:41 PM"); the day lives in the dividers
 * ("Today", "Yesterday", "Monday, November 30") and the full date in a tooltip. Formats follow the
 * user's locale, so a 24-hour locale reads "15:41".
 */

const DAY_MS = 86_400_000;

const WINTER = new Date(Date.UTC(2026, 0, 15));
const SUMMER = new Date(Date.UTC(2026, 6, 15));

/**
 * The computer's time zone, as offsets: now, in winter and in summer. It changes when the zone
 * does (travel, or a change in the settings), so what is worked out in one zone can be dropped.
 */
export function zoneStamp(): string {
  return `${new Date().getTimezoneOffset()} ${WINTER.getTimezoneOffset()} ${SUMMER.getTimezoneOffset()}`;
}

/**
 * One formatter per format and locale: making one costs far more than formatting with it, and a
 * list formats times for every row it draws and every day it divides. They are made again when
 * the computer's time zone changes, as new ones would read it.
 */
const formatters = new Map<string, Intl.DateTimeFormat>();
let formattersZone = zoneStamp();

function formatter(name: string, locale: string | undefined, options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const zone = zoneStamp();
  if (zone !== formattersZone) {
    formatters.clear();
    formattersZone = zone;
  }
  const key = `${name}:${locale ?? ""}`;
  let format = formatters.get(key);
  if (!format) {
    format = new Intl.DateTimeFormat(locale, options);
    formatters.set(key, format);
  }
  return format;
}

/** "3:41 PM" */
export function formatClock(date: Date | string, locale?: string): string {
  return formatter("clock", locale, { hour: "numeric", minute: "2-digit" }).format(new Date(date));
}

/** "Wednesday, December 3, 2026 at 3:41 PM", for tooltips. */
export function formatFullDate(date: Date | string, locale?: string): string {
  return formatter("full", locale, { dateStyle: "full", timeStyle: "short" }).format(new Date(date));
}

/** "Dec 3, 2026, 3:41 PM", where there are no dividers to give the day (search results). */
export function formatShortDateTime(date: Date | string, locale?: string): string {
  return formatter("short", locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(date));
}

/** "Dec 3", or "Dec 3, 2025" in another year: the day where a list has no dividers (the audit log). */
export function formatShortDate(date: Date | string, now: Date = new Date(), locale?: string): string {
  const d = new Date(date);
  return (d.getFullYear() === now.getFullYear()
    ? formatter("day", locale, { month: "short", day: "numeric" })
    : formatter("day-year", locale, { month: "short", day: "numeric", year: "numeric" })).format(d);
}

/** A key for the local calendar day, e.g. "2026-12-03". */
export function dayKey(date: Date | string): string {
  const d = new Date(date);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Calendar days from `date` back to `now`: 0 today, 1 yesterday. */
export function daysAgo(date: Date, now: Date): number {
  const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  return Math.round((startOfDay(now) - startOfDay(date)) / DAY_MS);
}

/** "Today", "Yesterday", "Monday, November 30", or "November 30, 2025" in another year. */
export function formatDayLabel(date: Date | string, now: Date = new Date(), locale?: string): string {
  const d = new Date(date);
  const days = daysAgo(d, now);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const sameYear = d.getFullYear() === now.getFullYear();
  return (sameYear
    ? formatter("weekday", locale, { weekday: "long", month: "long", day: "numeric" })
    : formatter("year", locale, { month: "long", day: "numeric", year: "numeric" })).format(d);
}
